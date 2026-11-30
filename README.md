# Credits Service

Multi-tenant credit management: Node.js (Fastify) + PostgreSQL, with Swagger UI for testing.

- Credits are held **per tenant, per category** (`user`, `agent`, `export`) and shared by all users of the tenant.
- Every action costs **1 credit**. Balances **never go negative**. Bulk requests (up to 10,000 items) are **all-or-nothing**.
- No expiry, no overdraft, no category borrowing, no admin adjustments, no auth (yet).

## Run it

```bash
docker compose up -d          # Postgres 16 on :5432 (or point DATABASE_URL at your own Postgres 13+)
cp .env.example .env
npm install
npm start                     # applies db/schema.sql on startup (idempotent), then listens on :3000
```

Open **http://localhost:3000/docs** for Swagger UI. Raw OpenAPI JSON is at `/docs/json`.

Quick path in Swagger: `POST /tenants` → copy the id → `POST .../credits/add` → `POST .../credits/consume` →
`POST .../credits/requests/{requestId}/outcomes` for failed items → `GET .../credits/balance`, `/usage`, `/transactions`.

Set `AUTO_MIGRATE=false` and run `npm run migrate` if you prefer to apply the schema yourself.

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/tenants/{tenantId}/credits/add` | Add credits to a category (idempotent, optional `source` tag) |
| POST | `/tenants/{tenantId}/credits/consume` | Charge `quantity` (or one per `itemRefs` entry), all-or-nothing |
| POST | `/tenants/{tenantId}/credits/requests/{requestId}/outcomes` | Report per-item success/failure; failures are refunded |
| GET | `/tenants/{tenantId}/credits/balance?category=` | Credits left (all categories if omitted) |
| GET | `/tenants/{tenantId}/credits/usage` | Dashboard data: group by `day`, `category`, `user`, `actionType` |
| GET | `/tenants/{tenantId}/credits/transactions` | Ledger / audit trail (keyset paginated) |
| GET | `/tenants/{tenantId}/credits/requests/{requestId}` | Request details and item status counts |
| POST/GET/PATCH | `/tenants`, `/tenants/{tenantId}` | Helpers so you can create/suspend tenants while testing |

Errors look like `{ "error": { "code": "...", "message": "...", "details": {...} } }`:

| Code | HTTP | When |
|---|---|---|
| `VALIDATION_ERROR` | 400 | Bad input, bulk over 10,000, duplicate `itemRefs` |
| `TENANT_SUSPENDED` | 403 | Add/consume on a suspended tenant |
| `TENANT_NOT_FOUND` / `REQUEST_NOT_FOUND` | 404 | Unknown ids |
| `INSUFFICIENT_CREDITS` | 409 | `details: { required, available }`; nothing was charged |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Same key, different payload |

## How correctness is guaranteed

- **Consume** is one transaction whose core is
  `UPDATE credit_balances SET available = available - :n WHERE ... AND available >= :n`.
  The row lock serializes concurrent consumers and the condition is re-checked against the committed value,
  so two requests of 100 against 150 credits can never both succeed. A `CHECK (available >= 0)` backs this up.
- **Idempotency:** `idempotencyKey` is unique per tenant. Retrying returns the original result with `replayed: true`;
  the same key with a different payload is rejected.
- **Outcomes:** item rows are locked in a deterministic order and move `pending → succeeded|failed` exactly once,
  so duplicate or concurrent failure reports refund exactly once. Failure reports are accepted for 24 hours after the
  consume request (`FAILURE_REPORT_WINDOW_HOURS`). Items never reported stay charged.
- **Ledger:** `credit_transactions` is append-only and every balance change writes a row in the same transaction.
  Reconcile with: `SELECT ... HAVING balance <> SUM(ledger.amount)` (should return no rows).
- **Usage dashboards:** `credit_usage_daily` is updated inside the consume/refund transactions (no workers).
  Days are UTC, and refunds count against the day of the original consumption.

## Layout

```
db/schema.sql                    idempotent schema
src/app.js                       Fastify app, Swagger, error handling
src/routes/                      route schemas (these generate the Swagger docs)
src/services/creditService.js    all transactional logic
src/db.js, config.js, errors.js  plumbing
```

## Notes and limits

- Amounts are plain integers; a single add is capped at 1,000,000,000,000 so values stay within JS safe-integer range.
- `action_type` and `user_id` are free-form text (max 64 and 128 chars).
- Not included yet (by design): auth, workers, replicas, alerts/webhooks, per-user limits, billing.
- Automated tests are not included yet.
