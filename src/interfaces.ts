import type {
  ExecutionContext,
  FactoryProvider,
  ModuleMetadata,
} from '@nestjs/common';

export interface StoredIdempotencyResponse {
  statusCode: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type ClaimResult =
  | { status: 'claimed'; lockToken: string }
  | { status: 'in_progress'; fingerprint: string }
  | {
      status: 'completed';
      fingerprint: string;
      response: StoredIdempotencyResponse;
    };

export interface IdempotencyStore {
  /**
   * Atomically claims `key` for in-flight execution if no unexpired record exists,
   * or returns the existing `in_progress` / `completed` state.
   */
  claim(
    key: string,
    fingerprint: string,
    inProgressTtlMs: number,
  ): Promise<ClaimResult>;

  /**
   * Persists the completed response for `ttlMs`, guarded by `lockToken` so an
   * expired worker cannot overwrite a newer execution.
   */
  complete(
    key: string,
    lockToken: string,
    fingerprint: string,
    response: StoredIdempotencyResponse,
    ttlMs: number,
  ): Promise<void>;

  /**
   * Releases an in-flight claim guarded by `lockToken` so retries can proceed
   * after transient failures or aborted requests.
   */
  release(key: string, lockToken: string): Promise<void>;
}

export interface IdempotentRouteOptions {
  /**
   * How long completed responses stay cached in milliseconds.
   * @default 86_400_000 (24 hours)
   */
  ttlMs?: number;

  /**
   * Lease duration for in-flight execution locks in milliseconds.
   * @default 60_000 (60 seconds)
   */
  inProgressTtlMs?: number;

  /**
   * Reject requests missing the `Idempotency-Key` header with `400 Bad Request`.
   * When `false`, requests without the header execute normally without deduplication.
   * @default false
   */
  required?: boolean;

  /**
   * Override the request header name for this route (case-insensitive).
   * @default 'idempotency-key'
   */
  headerName?: string;
}

export interface IdempotencyModuleOptions extends IdempotentRouteOptions {
  /**
   * Backing store implementation. Defaults to `MemoryIdempotencyStore`.
   */
  store?: IdempotencyStore;

  /**
   * Maximum allowed byte/character length of the `Idempotency-Key` header.
   * @default 255
   */
  maxKeyLength?: number;

  /**
   * Response header set to `'true'` when replaying a cached response.
   * Pass `false` to disable setting a replay header.
   * @default 'Idempotent-Replayed'
   */
  replayedHeader?: string | false;

  /**
   *Response headers from the original execution to persist and replay
   * (case-insensitive, e.g. `['location']`).
   */
  replayHeaders?: string[];

  /**
   * Isolates keys per caller/tenant (e.g. `(ctx) => req.user?.id`) so two
   * callers sending the same `Idempotency-Key` never collide.
   */
  scopeResolver?: (
    context: ExecutionContext,
  ) => string | undefined | Promise<string | undefined>;

  /**
   * Custom request fingerprint builder. Defaults to SHA-256 over HTTP method,
   * request path, and canonical JSON body.
   */
  fingerprintBuilder?: (
    context: ExecutionContext,
  ) => string | Promise<string>;

  /**
   * Register `IdempotencyInterceptor` globally via `APP_INTERCEPTOR`.
   * @default true
   */
  registerGlobalInterceptor?: boolean;

  /**
   * Register module providers globally.
   * @default true
   */
  isGlobal?: boolean;
}

export interface IdempotencyModuleAsyncOptions
  extends Pick<ModuleMetadata, 'imports'> {
  inject?: FactoryProvider['inject'];
  useFactory: (
    ...args: any[]
  ) => Promise<IdempotencyModuleOptions> | IdempotencyModuleOptions;
  registerGlobalInterceptor?: boolean;
  isGlobal?: boolean;
}
