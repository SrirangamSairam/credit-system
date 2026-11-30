export class AppError extends Error {
  constructor(statusCode, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const validationError = (message, details) =>
  new AppError(400, 'VALIDATION_ERROR', message, details);

export const tenantNotFound = (tenantId) =>
  new AppError(404, 'TENANT_NOT_FOUND', `Tenant ${tenantId} not found`);

export const tenantSuspended = (tenantId) =>
  new AppError(403, 'TENANT_SUSPENDED', `Tenant ${tenantId} is suspended`);

export const requestNotFound = (requestId) =>
  new AppError(404, 'REQUEST_NOT_FOUND', `Request ${requestId} not found for this tenant`);

export const idempotencyKeyReused = () =>
  new AppError(
    409,
    'IDEMPOTENCY_KEY_REUSED',
    'This idempotency key was already used with a different payload',
  );

export const insufficientCredits = (required, available) =>
  new AppError(
    409,
    'INSUFFICIENT_CREDITS',
    `Insufficient credits: ${required} required, ${available} available`,
    { required, available },
  );
