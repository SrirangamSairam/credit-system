import { config } from './config.js';
import { pool } from './db.js';
import { migrate } from './migrate.js';
import { buildApp } from './app.js';

const app = await buildApp();

try {
  if (config.autoMigrate) {
    await migrate();
    app.log.info('Database schema is up to date');
  }
  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Swagger docs: http://localhost:${config.port}/docs`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

const shutdown = async (signal) => {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
