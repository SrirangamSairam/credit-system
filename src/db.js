import pg from 'pg';
import { config } from './config.js';

// bigint (int8) -> JS number. Safe because amounts are capped far below 2^53.
pg.types.setTypeParser(20, (value) => Number.parseInt(value, 10));
// date -> 'YYYY-MM-DD' string, avoiding timezone shifts.
pg.types.setTypeParser(1082, (value) => value);

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
});

/**
 * Throw an instance of this inside a transaction callback to ROLLBACK and make
 * withTransaction resolve with `result` (used for idempotent replays).
 */
export class AbortTransaction {
  constructor(result) {
    this.result = result;
  }
}

// serialization_failure / deadlock_detected
const RETRYABLE = new Set(['40001', '40P01']);

/** Runs fn inside BEGIN/COMMIT (default READ COMMITTED). Retries on deadlock. */
export async function withTransaction(fn, { retries = 3 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // connection may already be broken; nothing more to do
      }
      if (err instanceof AbortTransaction) return err.result;
      if (RETRYABLE.has(err.code) && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}
