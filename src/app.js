import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import tenantRoutes from './routes/tenants.js';
import creditRoutes from './routes/credits.js';

export async function buildApp() {
  const app = Fastify({
    logger: { level: config.logLevel },
    // 10k-item bulk bodies are well under this
    bodyLimit: 5 * 1024 * 1024,
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Credits Service',
        version: '1.0.0',
        description:
          'Multi-tenant credit management. Credits live in a per-tenant pool for each category ' +
          '(`user`, `agent`, `export`), every action costs 1 credit, balances never go negative, ' +
          'and bulk requests are all-or-nothing.\n\n' +
          '**Quick start:** create a tenant, add credits, consume, then report outcomes for failed items to get refunds. ' +
          'Authentication is intentionally not implemented yet.',
      },
      tags: [
        { name: 'Credits', description: 'Add, consume, report outcomes, and read balances and usage' },
        { name: 'Tenants (helper)', description: 'Convenience endpoints for creating tenants while testing' },
        { name: 'System' },
      ],
    },
  });
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true, displayRequestDuration: true },
  });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Liveness and database check',
        response: { 200: { type: 'object', properties: { status: { type: 'string' } } } },
      },
    },
    async () => {
      await pool.query('SELECT 1');
      return { status: 'ok' };
    },
  );

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      return reply
        .code(err.statusCode)
        .send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err.validation) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: err.message, details: { issues: err.validation } },
      });
    }
    if (err.code === '22P02') {
      return reply
        .code(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: 'Malformed identifier' } });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply
        .code(err.statusCode)
        .send({ error: { code: 'BAD_REQUEST', message: err.message } });
    }
    request.log.error(err);
    return reply
      .code(500)
      .send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }),
  );

  // Handlers must be set BEFORE the route plugins are registered: plugin contexts inherit the
  // error handler that exists at registration time.
  await app.register(tenantRoutes);
  await app.register(creditRoutes);

  return app;
}
