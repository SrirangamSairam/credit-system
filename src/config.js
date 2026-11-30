import 'dotenv/config';

const int = (value, fallback) =>
  value === undefined || value === '' ? fallback : Number.parseInt(value, 10);

export const config = {
  port: int(process.env.PORT, 3000),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/credits',
  logLevel: process.env.LOG_LEVEL ?? 'info',
  autoMigrate: process.env.AUTO_MIGRATE !== 'false',
  dbPoolMax: int(process.env.DB_POOL_MAX, 20),
  // Failure reports are accepted for this long after the consume request was created.
  failureReportWindowHours: int(process.env.FAILURE_REPORT_WINDOW_HOURS, 24),
};

// These mirror CHECK constraints in db/schema.sql.
export const LIMITS = {
  maxBulkSize: 10000,
  // Keeps every balance far below 2^53 so bigint columns can be handled as JS numbers.
  maxCreditsPerAdd: 1_000_000_000_000,
};

export const CATEGORIES = ['user', 'agent', 'export'];
