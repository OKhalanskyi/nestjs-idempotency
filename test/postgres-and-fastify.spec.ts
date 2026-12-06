import 'reflect-metadata';
import { Body, Controller, HttpCode, Post, Res } from '@nestjs/common';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IdempotencyModule,
  Idempotent,
  PostgresIdempotencyStore,
  buildIdempotencyTableSql,
  createPrismaQueryable,
  quotePostgresTableName,
  type PostgresQueryable,
} from '../src/index.js';

describe('PostgresIdempotencyStore', () => {
  it('validates SQL identifiers and generates DDL with expiry index', () => {
    expect(quotePostgresTableName('idempotency_keys')).toBe('"idempotency_keys"');
    expect(quotePostgresTableName('billing.idempotency_keys')).toBe(
      '"billing"."idempotency_keys"',
    );
    expect(() => quotePostgresTableName('bad; DROP TABLE x;--')).toThrow(
      /Invalid PostgreSQL table identifier/,
    );

    const ddl = buildIdempotencyTableSql('billing.idempotency_keys');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "billing"."idempotency_keys"');
    expect(ddl).toContain('ON "billing"."idempotency_keys" (expires_at ASC)');
  });

  it('executes atomic CTE claim, lockToken-fenced complete/release, and pruneExpired', async () => {
    const state = new Map<
      string,
      {
        status: 'in_progress' | 'completed';
        fingerprint: string;
        lockToken: string | null;
        response: unknown;
        expiresAt: Date;
      }
    >();

    const mockDb: PostgresQueryable = {
      async query<TRow>(sql: string, params: readonly unknown[] = []) {
        if (sql.includes('WITH upserted AS')) {
          const [key, fp, token, now, expiresAt] = params as [
            string,
            string,
            string,
            Date,
            Date,
          ];
          const existing = state.get(key);
          if (!existing || existing.expiresAt.getTime() <= now.getTime()) {
            state.set(key, {
              status: 'in_progress',
              fingerprint: fp,
              lockToken: token,
              response: null,
              expiresAt,
            });
            return {
              rows: [
                {
                  status: 'in_progress',
                  fingerprint: fp,
                  lock_token: token,
                  response: null,
                  claimed: true,
                },
              ] as TRow[],
            };
          }
          return {
            rows: [
              {
                status: existing.status,
                fingerprint: existing.fingerprint,
                lock_token: existing.lockToken,
                response: existing.response,
                claimed: false,
              },
            ] as TRow[],
          };
        }

        if (sql.includes("SET status = 'completed'")) {
          const [key, token, fp, responseJson, expiresAt] = params as [
            string,
            string,
            string,
            string,
            Date,
          ];
          const existing = state.get(key);
          if (existing?.status === 'in_progress' && existing.lockToken === token) {
            state.set(key, {
              status: 'completed',
              fingerprint: fp,
              lockToken: null,
              response: JSON.parse(responseJson),
              expiresAt,
            });
          }
          return { rows: [] };
        }

        if (sql.includes("AND status = 'in_progress'")) {
          const [key, token] = params as [string, string];
          const existing = state.get(key);
          if (existing?.status === 'in_progress' && existing.lockToken === token) {
            state.delete(key);
          }
          return { rows: [] };
        }

        // pruneExpired
        const [cutoff] = params as [Date];
        const removed: Array<{ key: string }> = [];
        for (const [k, v] of state.entries()) {
          if (v.expiresAt.getTime() <= cutoff.getTime()) {
            state.delete(k);
            removed.push({ key: k });
          }
        }
        return { rows: removed as TRow[] };
      },
    };

    const prismaWrapped = createPrismaQueryable({
      async $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T> {
        const res = await mockDb.query(query, values);
        return res.rows as T;
      },
    });

    const store = new PostgresIdempotencyStore({
      db: prismaWrapped,
      tableName: 'public.idempotency_keys',
      keyPrefix: 'idem:',
    });

    const first = await store.claim('k1', 'fp1', 30_000);
    expect(first.status).toBe('claimed');
    if (first.status !== 'claimed') throw new Error('expected claimed');

    const concurrent = await store.claim('k1', 'fp1', 30_000);
    expect(concurrent).toEqual({ status: 'in_progress', fingerprint: 'fp1' });

    // Stale lockToken cannot complete or release
    await store.complete(
      'k1',
      'wrong-token',
      'fp1',
      { statusCode: 200, body: { bad: true } },
      60_000,
    );
    expect((await store.claim('k1', 'fp1', 30_000)).status).toBe('in_progress');

    await store.complete(
      'k1',
      first.lockToken,
      'fp1',
      { statusCode: 201, body: { id: 'ord_1' }, headers: { location: '/orders/ord_1' } },
      60_000,
    );

    const cached = await store.claim('k1', 'fp1', 30_000);
    expect(cached).toEqual({
      status: 'completed',
      fingerprint: 'fp1',
      response: {
        statusCode: 201,
        body: { id: 'ord_1' },
        headers: { location: '/orders/ord_1' },
      },
    });

    const pruned = await store.pruneExpired(new Date(Date.now() + 120_000));
    expect(pruned).toBe(1);
  });
});

@Controller('orders')
class FastifyOrdersController {
  executions = 0;

  @Post()
  @HttpCode(201)
  @Idempotent({ required: true })
  async create(
    @Body() body: { sku: string; qty: number },
    @Res({ passthrough: true }) reply: any,
  ) {
    this.executions += 1;
    const id = `ord_${this.executions}`;
    reply.header('location', `/orders/${id}`);
    return { id, sku: body.sku, qty: body.qty };
  }
}

describe('IdempotencyModule Fastify HTTP e2e', () => {
  let app: NestFastifyApplication;
  let controller: FastifyOrdersController;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        IdempotencyModule.forRoot({
          replayHeaders: ['location'],
        }),
      ],
      controllers: [FastifyOrdersController],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    controller = moduleRef.get(FastifyOrdersController);
  });

  afterEach(async () => {
    await app.close();
  });

  it('replays status, JSON body, and Fastify headers with Idempotent-Replayed: true', async () => {
    const r1 = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: { 'idempotency-key': 'fastify-k1' },
      payload: { sku: 'BOOK-1', qty: 2 },
    });

    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toEqual({ id: 'ord_1', sku: 'BOOK-1', qty: 2 });
    expect(r1.headers['location']).toBe('/orders/ord_1');
    expect(r1.headers['idempotent-replayed']).toBeUndefined();

    const r2 = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: { 'idempotency-key': 'fastify-k1' },
      payload: { qty: 2, sku: 'BOOK-1' },
    });

    expect(r2.statusCode).toBe(201);
    expect(r2.json()).toEqual({ id: 'ord_1', sku: 'BOOK-1', qty: 2 });
    expect(r2.headers['location']).toBe('/orders/ord_1');
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(controller.executions).toBe(1);

    // Different payload with same key returns 422
    const mismatch = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: { 'idempotency-key': 'fastify-k1' },
      payload: { sku: 'BOOK-1', qty: 99 },
    });
    expect(mismatch.statusCode).toBe(422);
    expect(controller.executions).toBe(1);
  });
});
