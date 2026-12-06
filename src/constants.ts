export const IDEMPOTENCY_OPTIONS = Symbol('IDEMPOTENCY_OPTIONS');
export const IDEMPOTENCY_STORE = Symbol('IDEMPOTENCY_STORE');
export const IDEMPOTENCY_METADATA = 'nestjs-idempotency:route-options';

export const DEFAULT_HEADER_NAME = 'idempotency-key';
export const DEFAULT_REPLAYED_HEADER = 'Idempotent-Replayed';
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_IN_PROGRESS_TTL_MS = 60 * 1000; // 60 seconds
export const DEFAULT_MAX_KEY_LENGTH = 255;
