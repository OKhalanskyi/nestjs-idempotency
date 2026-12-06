# nestjs-idempotency

[![npm version](https://img.shields.io/npm/v/@okhalanskyi/nestjs-idempotency.svg)](https://www.npmjs.com/package/@okhalanskyi/nestjs-idempotency)
[![CI](https://github.com/OKhalanskyi/nestjs-idempotency/actions/workflows/ci.yml/badge.svg)](https://github.com/OKhalanskyi/nestjs-idempotency/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Atomic `Idempotency-Key` request deduplication and response replay for NestJS HTTP APIs (Express and Fastify), following the [IETF `Idempotency-Key` specification](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/).

## Why

Naive `GET`-then-`SET` idempotency interceptors suffer from race conditions on concurrent retries, clobber newer executions when a slow worker's lock expires, or collide across tenants. `nestjs-idempotency` handles those failure modes out of the box:

- **Atomic claim + lock-token fencing** — `RedisIdempotencyStore` uses atomic Lua scripts (`EVAL`) so concurrent duplicates never execute the handler twice and expired workers cannot overwrite newer locks.
- **Payload-mismatch protection (`422`)** — Reusing the same `Idempotency-Key` with a different HTTP method, path, or JSON body (key-order independent) is rejected with `422 Unprocessable Entity`.
- **Concurrent in-flight conflict (`409`)** — Duplicate requests arriving while the original call is still executing receive `409 Conflict`.
- **Safe failure recovery** — Unhandled errors and aborted requests automatically release the in-flight lock so clients can retry safely.
- **Tenant / user key isolation** — `scopeResolver` namespaces keys per authenticated user or tenant so two callers sending `Idempotency-Key: 123` never collide.
- **Zero runtime dependencies** — Uses Node's built-in `node:crypto` and a structural `RedisEvalClient` interface compatible directly with `ioredis`.

## Installation

```bash
npm install @okhalanskyi/nestjs-idempotency
```

## Quick Start

### 1. Register `IdempotencyModule` (with Redis in production)

```ts
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import {
  IdempotencyModule,
  RedisIdempotencyStore,
} from '@okhalanskyi/nestjs-idempotency';

@Module({
  imports: [
    IdempotencyModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        store: new RedisIdempotencyStore(new Redis(config.getOrThrow('REDIS_URL'))),
        ttlMs: 24 * 60 * 60 * 1000, // 24h cached response retention
        inProgressTtlMs: 30 * 1000, // 30s in-flight lease
        replayHeaders: ['location'],
        scopeResolver: (ctx) => ctx.switchToHttp().getRequest().user?.id,
      }),
    }),
  ],
})
export class AppModule {}
```

*(For local development and integration tests, `IdempotencyModule.forRoot()` defaults to `MemoryIdempotencyStore`.)*

### 2. Decorate mutating endpoints with `@Idempotent()`

```ts
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { Idempotent } from '@okhalanskyi/nestjs-idempotency';

@Controller('payments')
export class PaymentsController {
  @Post()
  @HttpCode(201)
  @Idempotent({ required: true })
  async createCharge(@Body() dto: CreateChargeDto) {
    return this.paymentsService.charge(dto);
  }
}
```

## HTTP Behavior Matrix

| Scenario | Response |
| :--- | :--- |
| First request with valid `Idempotency-Key` | Executes handler, caches `{ statusCode, body, headers }`, returns original response |
| Retry after completion (same method, path, and canonical body) | Skips handler, replays cached status/body, sets `Idempotent-Replayed: true` |
| Retry while original request is still in flight (same payload) | `409 Conflict` |
| Same `Idempotency-Key` reused with different payload / route | `422 Unprocessable Entity` |
| Missing, empty, repeated, or overlong key when `required: true` | `400 Bad Request` |
| Handler throws an error | Releases in-flight lock (guarded by `lockToken`) and propagates the error so retries can run |

## PostgreSQL Store (No Redis Required)

If your stack already runs PostgreSQL (`pg` or Prisma), use `PostgresIdempotencyStore` — it claims keys in a single atomic CTE (`INSERT ... ON CONFLICT DO UPDATE WHERE expires_at <= NOW()`) with `lock_token` fencing:

```ts
import { Pool } from 'pg';
import {
  IdempotencyModule,
  PostgresIdempotencyStore,
  buildIdempotencyTableSql,
} from '@okhalanskyi/nestjs-idempotency';

// Migration DDL: console.log(buildIdempotencyTableSql('idempotency_keys'));

IdempotencyModule.forRootAsync({
  inject: [Pool],
  useFactory: (pool: Pool) => ({
    store: new PostgresIdempotencyStore({ db: pool, tableName: 'idempotency_keys' }),
    ttlMs: 24 * 60 * 60 * 1000,
  }),
});
```

## Custom Store Adapter

Implement `IdempotencyStore` to back deduplication with DynamoDB or another storage engine:

```ts
import type {
  ClaimResult,
  IdempotencyStore,
  StoredIdempotencyResponse,
} from '@okhalanskyi/nestjs-idempotency';
```

## Related Packages (NestJS Reliability Suite)

- [`@okhalanskyi/nestjs-idempotency`](https://github.com/OKhalanskyi/nestjs-idempotency) — **Inbound HTTP layer:** Atomic `Idempotency-Key` request deduplication & response replay for Express and Fastify (Redis & PostgreSQL).
- [`@okhalanskyi/nestjs-outbox`](https://github.com/OKhalanskyi/nestjs-outbox) — **Producer layer:** Transactional Outbox for NestJS & PostgreSQL (`FOR UPDATE SKIP LOCKED` relay, batch publishing, backoff & dead-lettering).
- [`@okhalanskyi/nestjs-inbox`](https://github.com/OKhalanskyi/nestjs-inbox) — **Consumer layer:** Transactional Inbox & idempotent message consumer (`@IdempotentConsumer()`) for SQS, NATS JetStream, Kafka, and webhooks.

## License

[MIT](./LICENSE)
