import { createTenant, getTenant, setTenantStatus } from '../services/creditService.js';
import { tenant, tenantIdParam, errs } from '../schemas.js';

/** Helper endpoints so the credit APIs can be exercised end-to-end from Swagger. */
export default async function tenantRoutes(app) {
  app.post(
    '/tenants',
    {
      schema: {
        tags: ['Tenants (helper)'],
        summary: 'Create a tenant',
        description:
          'Convenience endpoint for testing. Balances are created lazily when credits are first added.',
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: { name: { type: 'string', minLength: 1, maxLength: 200, examples: ['Acme Corp'] } },
        },
        response: { 201: tenant, ...errs(400, 500) },
      },
    },
    async (request, reply) => reply.code(201).send(await createTenant(request.body)),
  );

  app.get(
    '/tenants/:tenantId',
    {
      schema: {
        tags: ['Tenants (helper)'],
        summary: 'Get a tenant',
        params: tenantIdParam,
        response: { 200: tenant, ...errs(400, 404) },
      },
    },
    async (request) => getTenant({ tenantId: request.params.tenantId }),
  );

  app.patch(
    '/tenants/:tenantId',
    {
      schema: {
        tags: ['Tenants (helper)'],
        summary: 'Activate or suspend a tenant',
        description: 'Suspended tenants cannot add or consume credits (reads and outcome reports still work).',
        params: tenantIdParam,
        body: {
          type: 'object',
          required: ['status'],
          additionalProperties: false,
          properties: { status: { type: 'string', enum: ['active', 'suspended'] } },
        },
        response: { 200: tenant, ...errs(400, 404) },
      },
    },
    async (request) =>
      setTenantStatus({ tenantId: request.params.tenantId, status: request.body.status }),
  );
}
