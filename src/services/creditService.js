import crypto from 'node:crypto';
import { pool, withTransaction, AbortTransaction } from '../db.js';
import { config, CATEGORIES, LIMITS } from '../config.js';
import {
  AppError,
  validationError,
  tenantNotFound,
  tenantSuspended,
  requestNotFound,
  idempotencyKeyReused,
  insufficientCredits,
} from '../errors.js';

const sha256 = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function requireTenant(client, tenantId, { mustBeActive }) {
  const { rows } = await client.query('SELECT status FROM tenants WHERE id = $1', [tenantId]);
  if (rows.length === 0) throw tenantNotFound(tenantId);
  if (mustBeActive && rows[0].status !== 'active') throw tenantSuspended(tenantId);
}

// ---------------------------------------------------------------------------
// ADD CREDITS
// ---------------------------------------------------------------------------

async function findAdd(client, tenantId, idempotencyKey) {
  const { rows } = await client.query(
    `SELECT id, category, amount, balance_after, source
       FROM credit_transactions
      WHERE tenant_id = $1 AND idempotency_key = $2 AND type = 'add'`,
    [tenantId, idempotencyKey],
  );
  return rows[0];
}

function replayAdd(tenantId, existing, { category, amount, source }) {
  if (
    existing.category !== category ||
    existing.amount !== amount ||
    (existing.source ?? null) !== (source ?? null)
  ) {
    throw idempotencyKeyReused();
  }
  return {
    tenantId,
    category,
    amountAdded: amount,
    balanceAfter: existing.balance_after,
    transactionId: existing.id,
    replayed: true,
  };
}

export async function addCredits({ tenantId, category, amount, idempotencyKey, source }) {
  if (!CATEGORIES.includes(category)) throw validationError(`Unknown category "${category}"`);
  if (!Number.isInteger(amount) || amount < 1 || amount > LIMITS.maxCreditsPerAdd) {
    throw validationError(`amount must be an integer between 1 and ${LIMITS.maxCreditsPerAdd}`);
  }

  return withTransaction(async (client) => {
    await requireTenant(client, tenantId, { mustBeActive: true });

    const existing = await findAdd(client, tenantId, idempotencyKey);
    if (existing) return replayAdd(tenantId, existing, { category, amount, source });

    // The upsert takes the row lock on the balance, serializing concurrent adds/consumes.
    const bal = await client.query(
      `INSERT INTO credit_balances (tenant_id, category, available)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, category)
       DO UPDATE SET available = credit_balances.available + EXCLUDED.available,
                     updated_at = now()
       RETURNING available`,
      [tenantId, category, amount],
    );
    const balanceAfter = bal.rows[0].available;

    const ins = await client.query(
      `INSERT INTO credit_transactions
         (tenant_id, category, type, amount, balance_after, idempotency_key, source)
       VALUES ($1, $2, 'add', $3, $4, $5, $6)
       ON CONFLICT (tenant_id, idempotency_key) WHERE type = 'add' DO NOTHING
       RETURNING id`,
      [tenantId, category, amount, balanceAfter, idempotencyKey, source ?? null],
    );

    if (ins.rowCount === 0) {
      // Lost a race with an identical concurrent request: undo our balance bump and replay.
      const raced = await findAdd(client, tenantId, idempotencyKey);
      throw new AbortTransaction(replayAdd(tenantId, raced, { category, amount, source }));
    }

    return {
      tenantId,
      category,
      amountAdded: amount,
      balanceAfter,
      transactionId: ins.rows[0].id,
      replayed: false,
    };
  });
}

// ---------------------------------------------------------------------------
// CONSUME (all-or-nothing, 1 credit per item)
// ---------------------------------------------------------------------------

async function loadConsumeReplay(client, tenantId, idempotencyKey, requestHash) {
  const { rows } = await client.query(
    `SELECT id, category, action_type, user_id, quantity, request_hash
       FROM credit_requests
      WHERE tenant_id = $1 AND idempotency_key = $2`,
    [tenantId, idempotencyKey],
  );
  if (rows.length === 0) {
    // The conflicting transaction vanished between our insert and this read; retry the whole thing.
    throw Object.assign(new Error('retry consume'), { code: '40001' });
  }
  const req = rows[0];
  if (req.request_hash !== requestHash) throw idempotencyKeyReused();

  const items = await client.query(
    `SELECT item_ref, status FROM credit_request_items WHERE request_id = $1 ORDER BY position`,
    [req.id],
  );
  const ledger = await client.query(
    `SELECT balance_after FROM credit_transactions WHERE request_id = $1 AND type = 'consume'`,
    [req.id],
  );
  return {
    requestId: req.id,
    tenantId,
    category: req.category,
    actionType: req.action_type,
    userId: req.user_id,
    quantity: req.quantity,
    creditsCharged: req.quantity,
    balanceAfter: ledger.rows[0]?.balance_after ?? 0,
    items: items.rows.map((i) => ({ itemRef: i.item_ref, status: i.status })),
    replayed: true,
  };
}

export async function consumeCredits({
  tenantId,
  category,
  actionType,
  userId,
  idempotencyKey,
  quantity,
  itemRefs,
}) {
  if (!CATEGORIES.includes(category)) throw validationError(`Unknown category "${category}"`);
  if (quantity === undefined && itemRefs === undefined) {
    throw validationError('Provide quantity, itemRefs, or both');
  }

  let qty = quantity;
  if (itemRefs !== undefined) {
    if (new Set(itemRefs).size !== itemRefs.length) {
      throw validationError('itemRefs must be unique within a request');
    }
    if (qty !== undefined && qty !== itemRefs.length) {
      throw validationError('quantity must equal itemRefs.length when both are provided');
    }
    qty = itemRefs.length;
  }
  if (!Number.isInteger(qty) || qty < 1 || qty > LIMITS.maxBulkSize) {
    throw validationError(`quantity must be an integer between 1 and ${LIMITS.maxBulkSize}`);
  }

  const requestHash = sha256({ category, actionType, userId, quantity: qty, itemRefs: itemRefs ?? null });
  const refs = itemRefs ?? Array.from({ length: qty }, () => crypto.randomUUID());

  return withTransaction(async (client) => {
    await requireTenant(client, tenantId, { mustBeActive: true });

    const ins = await client.query(
      `INSERT INTO credit_requests
         (tenant_id, category, action_type, user_id, quantity, idempotency_key, request_hash, usage_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, (now() AT TIME ZONE 'utc')::date)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id, usage_date`,
      [tenantId, category, actionType, userId, qty, idempotencyKey, requestHash],
    );
    if (ins.rowCount === 0) {
      throw new AbortTransaction(
        await loadConsumeReplay(client, tenantId, idempotencyKey, requestHash),
      );
    }
    const { id: requestId, usage_date: usageDate } = ins.rows[0];

    // The atomic check-and-decrement: the row lock serializes concurrent consumers, and the
    // WHERE clause is re-evaluated against the committed balance once the lock is granted.
    const upd = await client.query(
      `UPDATE credit_balances
          SET available = available - $3, updated_at = now()
        WHERE tenant_id = $1 AND category = $2 AND available >= $3
        RETURNING available`,
      [tenantId, category, qty],
    );
    if (upd.rowCount === 0) {
      const cur = await client.query(
        'SELECT available FROM credit_balances WHERE tenant_id = $1 AND category = $2',
        [tenantId, category],
      );
      throw insufficientCredits(qty, cur.rows[0]?.available ?? 0);
    }
    const balanceAfter = upd.rows[0].available;

    await client.query(
      `INSERT INTO credit_request_items (request_id, item_ref, tenant_id, position)
       SELECT $1, t.ref, $2, t.ord::int
         FROM unnest($3::text[]) WITH ORDINALITY AS t(ref, ord)`,
      [requestId, tenantId, refs],
    );

    await client.query(
      `INSERT INTO credit_transactions (tenant_id, category, type, amount, balance_after, request_id)
       VALUES ($1, $2, 'consume', $3, $4, $5)`,
      [tenantId, category, -qty, balanceAfter, requestId],
    );

    await client.query(
      `INSERT INTO credit_usage_daily (tenant_id, category, usage_date, user_id, action_type, consumed)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, category, usage_date, user_id, action_type)
       DO UPDATE SET consumed = credit_usage_daily.consumed + EXCLUDED.consumed`,
      [tenantId, category, usageDate, userId, actionType, qty],
    );

    return {
      requestId,
      tenantId,
      category,
      actionType,
      userId,
      quantity: qty,
      creditsCharged: qty,
      balanceAfter,
      items: refs.map((itemRef) => ({ itemRef, status: 'pending' })),
      replayed: false,
    };
  });
}

// ---------------------------------------------------------------------------
// REPORT OUTCOMES (failures are refunded; 24h window applies to failure reports)
// ---------------------------------------------------------------------------

export async function reportOutcomes({ tenantId, requestId, outcomes }) {
  const seen = new Set();
  for (const o of outcomes) {
    if (seen.has(o.itemRef)) throw validationError(`Duplicate itemRef in outcomes: ${o.itemRef}`);
    seen.add(o.itemRef);
  }

  return withTransaction(async (client) => {
    await requireTenant(client, tenantId, { mustBeActive: false }); // refunds still work if suspended

    const reqRes = await client.query(
      `SELECT category, action_type, user_id, usage_date,
              (now() > created_at + make_interval(hours => $3)) AS window_expired
         FROM credit_requests
        WHERE id = $1 AND tenant_id = $2`,
      [requestId, tenantId, config.failureReportWindowHours],
    );
    if (reqRes.rowCount === 0) throw requestNotFound(requestId);
    const req = reqRes.rows[0];

    // Lock every referenced item in a deterministic order, so concurrent reports cannot deadlock
    // and only one of them can flip a given item out of 'pending'.
    const locked = await client.query(
      `SELECT item_ref, status
         FROM credit_request_items
        WHERE request_id = $1 AND item_ref = ANY($2::text[])
        ORDER BY item_ref
        FOR UPDATE`,
      [requestId, outcomes.map((o) => o.itemRef)],
    );
    const current = new Map(locked.rows.map((r) => [r.item_ref, r.status]));

    const toFail = [];
    const toSucceed = [];
    const results = outcomes.map((o) => {
      const base = { itemRef: o.itemRef, reportedStatus: o.status };
      const cur = current.get(o.itemRef);
      if (cur === undefined) return { ...base, result: 'not_found' };
      if (cur === o.status) return { ...base, result: 'already_in_state' };
      if (cur !== 'pending') return { ...base, result: 'conflict' };
      if (o.status === 'failed' && req.window_expired) return { ...base, result: 'window_expired' };
      (o.status === 'failed' ? toFail : toSucceed).push(o.itemRef);
      return { ...base, result: 'updated' };
    });

    if (toSucceed.length > 0) {
      await client.query(
        `UPDATE credit_request_items SET status = 'succeeded', settled_at = now()
          WHERE request_id = $1 AND item_ref = ANY($2::text[]) AND status = 'pending'`,
        [requestId, toSucceed],
      );
    }

    const refunded = toFail.length;
    let balanceAfter;
    if (refunded > 0) {
      await client.query(
        `UPDATE credit_request_items SET status = 'failed', settled_at = now()
          WHERE request_id = $1 AND item_ref = ANY($2::text[]) AND status = 'pending'`,
        [requestId, toFail],
      );

      const bal = await client.query(
        `UPDATE credit_balances SET available = available + $3, updated_at = now()
          WHERE tenant_id = $1 AND category = $2
          RETURNING available`,
        [tenantId, req.category, refunded],
      );
      if (bal.rowCount === 0) throw new AppError(500, 'INTERNAL_ERROR', 'Balance row missing for refund');
      balanceAfter = bal.rows[0].available;

      await client.query(
        `INSERT INTO credit_transactions (tenant_id, category, type, amount, balance_after, request_id)
         VALUES ($1, $2, 'refund', $3, $4, $5)`,
        [tenantId, req.category, refunded, balanceAfter, requestId],
      );

      // Refund is attributed to the day of the ORIGINAL consumption.
      const usage = await client.query(
        `UPDATE credit_usage_daily SET refunded = refunded + $6
          WHERE tenant_id = $1 AND category = $2 AND usage_date = $3
            AND user_id = $4 AND action_type = $5`,
        [tenantId, req.category, req.usage_date, req.user_id, req.action_type, refunded],
      );
      if (usage.rowCount === 0) throw new AppError(500, 'INTERNAL_ERROR', 'Usage row missing for refund');
    } else {
      const bal = await client.query(
        'SELECT available FROM credit_balances WHERE tenant_id = $1 AND category = $2',
        [tenantId, req.category],
      );
      balanceAfter = bal.rows[0]?.available ?? 0;
    }

    const summary = { updated: 0, alreadyInState: 0, conflict: 0, notFound: 0, windowExpired: 0 };
    const keyOf = {
      updated: 'updated',
      already_in_state: 'alreadyInState',
      conflict: 'conflict',
      not_found: 'notFound',
      window_expired: 'windowExpired',
    };
    for (const r of results) summary[keyOf[r.result]] += 1;

    return { requestId, refundedCredits: refunded, balanceAfter, summary, results };
  });
}

// ---------------------------------------------------------------------------
// READS
// ---------------------------------------------------------------------------

export async function getBalances({ tenantId, category }) {
  await requireTenant(pool, tenantId, { mustBeActive: false });
  const { rows } = await pool.query(
    `SELECT category, available FROM credit_balances
      WHERE tenant_id = $1 AND ($2::text IS NULL OR category = $2)`,
    [tenantId, category ?? null],
  );
  const byCategory = new Map(rows.map((r) => [r.category, r.available]));
  const wanted = category ? [category] : CATEGORIES;
  return {
    tenantId,
    balances: wanted.map((c) => ({ category: c, available: byCategory.get(c) ?? 0 })),
  };
}

export async function getRequest({ tenantId, requestId, includeItems }) {
  await requireTenant(pool, tenantId, { mustBeActive: false });
  const { rows } = await pool.query(
    `SELECT id, category, action_type, user_id, quantity, usage_date, created_at
       FROM credit_requests WHERE id = $1 AND tenant_id = $2`,
    [requestId, tenantId],
  );
  if (rows.length === 0) throw requestNotFound(requestId);
  const r = rows[0];

  const counts = await pool.query(
    `SELECT status, count(*)::bigint AS n FROM credit_request_items
      WHERE request_id = $1 GROUP BY status`,
    [requestId],
  );
  const c = { pending: 0, succeeded: 0, failed: 0 };
  for (const row of counts.rows) c[row.status] = row.n;

  const out = {
    requestId: r.id,
    tenantId,
    category: r.category,
    actionType: r.action_type,
    userId: r.user_id,
    quantity: r.quantity,
    usageDate: r.usage_date,
    createdAt: r.created_at,
    counts: c,
  };
  if (includeItems) {
    const items = await pool.query(
      `SELECT item_ref, status, settled_at FROM credit_request_items
        WHERE request_id = $1 ORDER BY position`,
      [requestId],
    );
    out.items = items.rows.map((i) => ({
      itemRef: i.item_ref,
      status: i.status,
      settledAt: i.settled_at,
    }));
  }
  return out;
}

const USAGE_GROUPS = {
  day: { column: 'usage_date', key: 'usageDate' },
  category: { column: 'category', key: 'category' },
  user: { column: 'user_id', key: 'userId' },
  actionType: { column: 'action_type', key: 'actionType' },
};

export async function getUsage({ tenantId, category, from, to, userId, actionType, groupBy, limit }) {
  await requireTenant(pool, tenantId, { mustBeActive: false });

  const groups = [...new Set((groupBy ?? 'day').split(',').map((g) => g.trim()).filter(Boolean))];
  if (groups.length === 0) throw validationError('groupBy must list at least one dimension');
  for (const g of groups) {
    if (!USAGE_GROUPS[g]) {
      throw validationError(
        `Unknown groupBy value "${g}". Allowed: ${Object.keys(USAGE_GROUPS).join(', ')}`,
      );
    }
  }
  if (from && to && from > to) throw validationError('from must not be after to');

  const where = ['tenant_id = $1'];
  const params = [tenantId];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (category) add('category = ?', category);
  if (from) add('usage_date >= ?', from);
  if (to) add('usage_date <= ?', to);
  if (userId) add('user_id = ?', userId);
  if (actionType) add('action_type = ?', actionType);
  const whereSql = where.join(' AND ');

  const cols = groups.map((g) => USAGE_GROUPS[g].column);

  const rowsRes = await pool.query(
    `SELECT ${cols.join(', ')},
            SUM(consumed)::bigint AS consumed, SUM(refunded)::bigint AS refunded
       FROM credit_usage_daily
      WHERE ${whereSql}
      GROUP BY ${cols.join(', ')}
      ORDER BY ${cols.join(', ')}
      LIMIT ${Number(limit) || 1000}`,
    params,
  );

  const totalsRes = await pool.query(
    `SELECT COALESCE(SUM(consumed), 0)::bigint AS consumed,
            COALESCE(SUM(refunded), 0)::bigint AS refunded
       FROM credit_usage_daily WHERE ${whereSql}`,
    params,
  );

  const rows = rowsRes.rows.map((r) => {
    const row = {};
    groups.forEach((g, i) => {
      row[USAGE_GROUPS[g].key] = r[cols[i]];
    });
    row.consumed = r.consumed;
    row.refunded = r.refunded;
    row.net = r.consumed - r.refunded;
    return row;
  });
  const t = totalsRes.rows[0];
  return {
    tenantId,
    groupBy: groups,
    rows,
    totals: { consumed: t.consumed, refunded: t.refunded, net: t.consumed - t.refunded },
  };
}

export async function listTransactions({ tenantId, category, type, limit, beforeId }) {
  await requireTenant(pool, tenantId, { mustBeActive: false });
  const take = Math.min(Number(limit) || 50, 500);
  const { rows } = await pool.query(
    `SELECT id, category, type, amount, balance_after, request_id, idempotency_key, source, created_at
       FROM credit_transactions
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR category = $2)
        AND ($3::text IS NULL OR type = $3)
        AND ($4::bigint IS NULL OR id < $4)
      ORDER BY id DESC
      LIMIT $5`,
    [tenantId, category ?? null, type ?? null, beforeId ?? null, take + 1],
  );
  const page = rows.slice(0, take);
  return {
    tenantId,
    transactions: page.map((r) => ({
      id: r.id,
      category: r.category,
      type: r.type,
      amount: r.amount,
      balanceAfter: r.balance_after,
      requestId: r.request_id,
      idempotencyKey: r.idempotency_key,
      source: r.source,
      createdAt: r.created_at,
    })),
    nextBeforeId: rows.length > take ? page[page.length - 1].id : null,
  };
}

// ---------------------------------------------------------------------------
// TENANTS (helpers so the API can be exercised end-to-end from Swagger)
// ---------------------------------------------------------------------------

const tenantRow = (r) => ({ id: r.id, name: r.name, status: r.status, createdAt: r.created_at });

export async function createTenant({ name }) {
  const { rows } = await pool.query(
    'INSERT INTO tenants (name) VALUES ($1) RETURNING id, name, status, created_at',
    [name],
  );
  return tenantRow(rows[0]);
}

export async function getTenant({ tenantId }) {
  const { rows } = await pool.query(
    'SELECT id, name, status, created_at FROM tenants WHERE id = $1',
    [tenantId],
  );
  if (rows.length === 0) throw tenantNotFound(tenantId);
  return tenantRow(rows[0]);
}

export async function setTenantStatus({ tenantId, status }) {
  const { rows } = await pool.query(
    'UPDATE tenants SET status = $2 WHERE id = $1 RETURNING id, name, status, created_at',
    [tenantId, status],
  );
  if (rows.length === 0) throw tenantNotFound(tenantId);
  return tenantRow(rows[0]);
}
