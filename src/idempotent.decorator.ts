import { SetMetadata } from '@nestjs/common';
import { IDEMPOTENCY_METADATA } from './constants.js';
import type { IdempotentRouteOptions } from './interfaces.js';

/**
 * Marks a controller or route handler as idempotent using the `Idempotency-Key`
 * HTTP request header.
 */
export function Idempotent(
  options: IdempotentRouteOptions = {},
): MethodDecorator & ClassDecorator {
  return SetMetadata(IDEMPOTENCY_METADATA, options);
}
