import { CATEGORIES, LIMITS } from './config.js';

export const category = { type: 'string', enum: CATEGORIES, description: 'Credit category' };

export const tenantIdParam = {
  type: 'object',
  required: ['tenantId'],
  properties: { tenantId: { type: 'string', format: 'uuid', description: 'Tenant id' } },
};

export const requestParams = {
  type: 'object',
  required: ['tenantId', 'requestId'],
  properties: {
    tenantId: { type: 'string', format: 'uuid' },
    requestId: { type: 'string', format: 'uuid', description: 'requestId returned by consume' },
  },
};

// Built fresh for every use: Fastify/swagger may mutate schema objects in place, so sharing
// nested objects between routes is unsafe.
const errorResponse = (description) => ({
  description,
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: { type: 'object', additionalProperties: true },
      },
    },
  },
});

const errorTemplates = {
  400: errorResponse('VALIDATION_ERROR'),
  403: errorResponse('TENANT_SUSPENDED'),
  404: errorResponse('TENANT_NOT_FOUND / REQUEST_NOT_FOUND'),
  409: errorResponse('INSUFFICIENT_CREDITS / IDEMPOTENCY_KEY_REUSED'),
  500: errorResponse('INTERNAL_ERROR'),
};

/** Fresh copies of the requested error response schemas, e.g. ...errs(400, 404). */
export const errs = (...codes) =>
  Object.fromEntries(codes.map((c) => [c, structuredClone(errorTemplates[c])]));

export const tenant = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    status: { type: 'string', enum: ['active', 'suspended'] },
    createdAt: { type: 'string', format: 'date-time' },
  },
};

export const itemStatus = { type: 'string', enum: ['pending', 'succeeded', 'failed'] };

export const idempotencyKey = {
  type: 'string',
  minLength: 1,
  maxLength: 128,
  description:
    'Unique per tenant for this operation. Retrying with the same key and payload returns the original result without charging again.',
};

export const bulkLimit = LIMITS.maxBulkSize;
export const maxCreditsPerAdd = LIMITS.maxCreditsPerAdd;
