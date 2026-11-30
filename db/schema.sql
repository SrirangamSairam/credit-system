-- Multi-tenant credit system schema (PostgreSQL 13+).
-- Idempotent: safe to run on every startup. Default READ COMMITTED isolation is sufficient.

CREATE TABLE IF NOT EXISTS tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS credit_categories (
  code text PRIMARY KEY
);
INSERT INTO credit_categories (code) VALUES ('user'), ('agent'), ('export')
  ON CONFLICT (code) DO NOTHING;

-- One row per (tenant, category), created lazily on first add.
-- The CHECK is a DB-level backstop: no code path can drive a balance below zero.
CREATE TABLE IF NOT EXISTS credit_balances (
  tenant_id   uuid   NOT NULL REFERENCES tenants (id),
  category    text   NOT NULL REFERENCES credit_categories (code),
  available   bigint NOT NULL DEFAULT 0 CHECK (available >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, category)
);

-- One row per consume call (single action or bulk of up to 10000). Every item costs 1 credit.
CREATE TABLE IF NOT EXISTS credit_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  category         text NOT NULL REFERENCES credit_categories (code),
  action_type      text NOT NULL CHECK (char_length(action_type) BETWEEN 1 AND 64),
  user_id          text NOT NULL CHECK (char_length(user_id) BETWEEN 1 AND 128),
  quantity         int  NOT NULL CHECK (quantity BETWEEN 1 AND 10000),
  idempotency_key  text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash     text NOT NULL,
  usage_date       date NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

-- One row per charged unit. Status is terminal once it leaves 'pending'.
CREATE TABLE IF NOT EXISTS credit_request_items (
  request_id  uuid NOT NULL REFERENCES credit_requests (id),
  item_ref    text NOT NULL CHECK (char_length(item_ref) BETWEEN 1 AND 128),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  position    int  NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  settled_at  timestamptz,
  PRIMARY KEY (request_id, item_ref)
);
CREATE INDEX IF NOT EXISTS credit_request_items_tenant_ref_idx
  ON credit_request_items (tenant_id, item_ref);

-- Append-only ledger. Never UPDATE or DELETE rows here.
CREATE TABLE IF NOT EXISTS credit_transactions (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid   NOT NULL REFERENCES tenants (id),
  category         text   NOT NULL REFERENCES credit_categories (code),
  type             text   NOT NULL CHECK (type IN ('add', 'consume', 'refund')),
  amount           bigint NOT NULL,
  balance_after    bigint NOT NULL CHECK (balance_after >= 0),
  request_id       uuid REFERENCES credit_requests (id),
  idempotency_key  text,
  source           text CHECK (char_length(source) <= 64),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (type = 'consume' AND amount < 0) OR
    (type IN ('add', 'refund') AND amount > 0)
  ),
  CHECK (type <> 'add' OR idempotency_key IS NOT NULL),
  CHECK (type = 'add' OR request_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS credit_transactions_add_idem_uq
  ON credit_transactions (tenant_id, idempotency_key) WHERE type = 'add';
CREATE INDEX IF NOT EXISTS credit_transactions_tenant_cat_idx
  ON credit_transactions (tenant_id, category, id DESC);
CREATE INDEX IF NOT EXISTS credit_transactions_request_idx
  ON credit_transactions (request_id) WHERE request_id IS NOT NULL;

-- Dashboard rollup maintained inside the consume/refund transactions.
-- consumed == number of actions charged (1 credit each). Net = consumed - refunded.
-- Refunds are attributed to the ORIGINAL consumption day.
CREATE TABLE IF NOT EXISTS credit_usage_daily (
  tenant_id    uuid   NOT NULL REFERENCES tenants (id),
  category     text   NOT NULL REFERENCES credit_categories (code),
  usage_date   date   NOT NULL,
  user_id      text   NOT NULL,
  action_type  text   NOT NULL,
  consumed     bigint NOT NULL DEFAULT 0 CHECK (consumed >= 0),
  refunded     bigint NOT NULL DEFAULT 0 CHECK (refunded >= 0),
  PRIMARY KEY (tenant_id, category, usage_date, user_id, action_type),
  CHECK (refunded <= consumed)
);
