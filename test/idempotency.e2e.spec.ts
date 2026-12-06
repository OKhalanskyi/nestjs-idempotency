import 'reflect-metadata';
import {
  Body,
  Controller,
  HttpCode,
  InternalServerErrorException,
  Post,
  Res,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdempotencyModule, Idempotent } from '../src/index.js';

@Controller('payments')
class PaymentsController {
  executions = 0;
  failNext = false;
  delayMs = 0;

  @Post()
  @HttpCode(201)
  @Idempotent({ required: true })
  async create(
    @Body() body: { amount: number; currency: string },
    @Res({ passthrough: true }) res: any,
  ) {
    this.executions += 1;
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    if (this.failNext) {
      this.failNext = false;
      throw new InternalServerErrorException('Upstream gateway timeout');
    }
    const id = `pay_${this.executions}`;
    res.setHeader('Location', `/payments/${id}`);
    return { id, amount: body.amount, currency: body.currency };
  }

  @Post('optional')
  @Idempotent({ required: false })
  async optional(@Body() body: { note: string }) {
    this.executions += 1;
    return { count: this.executions, note: body.note };
  }
}

describe('IdempotencyModule HTTP e2e', () => {
  let app: INestApplication;
  let controller: PaymentsController;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        IdempotencyModule.forRoot({
          replayHeaders: ['Location'],
          scopeResolver: (ctx) =>
            ctx.switchToHttp().getRequest().headers['x-tenant-id'],
        }),
      ],
      controllers: [PaymentsController],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    controller = moduleRef.get(PaymentsController);
  });

  afterEach(async () => {
    await app.close();
  });

  it('executes once and replays status, body, and headers on duplicate retries', async () => {
    const first = await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'key-1')
      .send({ amount: 5000, currency: 'USD' })
      .expect(201);

    expect(first.body).toEqual({ id: 'pay_1', amount: 5000, currency: 'USD' });
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(first.headers['location']).toBe('/payments/pay_1');

    // Reordered JSON keys still match the canonical fingerprint
    const replay = await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'key-1')
      .send({ currency: 'USD', amount: 5000 })
      .expect(201);

    expect(replay.body).toEqual(first.body);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.headers['location']).toBe('/payments/pay_1');
    expect(controller.executions).toBe(1);
  });

  it('rejects reusing an Idempotency-Key with a different payload (422)', async () => {
    await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'key-mismatch')
      .send({ amount: 5000, currency: 'USD' })
      .expect(201);

    await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'key-mismatch')
      .send({ amount: 9999, currency: 'USD' })
      .expect(422);

    expect(controller.executions).toBe(1);
  });

  it('returns 409 Conflict when a duplicate request arrives while in flight', async () => {
    controller.delayMs = 80;

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/payments')
        .set('Idempotency-Key', 'key-concurrent')
        .send({ amount: 1000, currency: 'EUR' }),
      new Promise<request.Response>((resolve) =>
        setTimeout(() => {
          void request(app.getHttpServer())
            .post('/payments')
            .set('Idempotency-Key', 'key-concurrent')
            .send({ amount: 1000, currency: 'EUR' })
            .then(resolve);
        }, 15),
      ),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    expect(controller.executions).toBe(1);
  });

  it('releases the lock on handler error so retries can succeed', async () => {
    controller.failNext = true;

    await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'key-retry-after-500')
      .send({ amount: 3000, currency: 'USD' })
      .expect(500);

    const recovered = await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'key-retry-after-500')
      .send({ amount: 3000, currency: 'USD' })
      .expect(201);

    expect(recovered.body.id).toBe('pay_2');
    expect(controller.executions).toBe(2);
  });

  it('enforces required header (400) and allows passthrough when optional', async () => {
    await request(app.getHttpServer())
      .post('/payments')
      .send({ amount: 100, currency: 'USD' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/payments/optional')
      .send({ note: 'a' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/payments/optional')
      .send({ note: 'a' })
      .expect(201);

    expect(controller.executions).toBe(2);
  });

  it('isolates keys across tenants via scopeResolver', async () => {
    const t1 = await request(app.getHttpServer())
      .post('/payments')
      .set('x-tenant-id', 'tenant_a')
      .set('Idempotency-Key', 'shared-key')
      .send({ amount: 500, currency: 'USD' })
      .expect(201);

    const t2 = await request(app.getHttpServer())
      .post('/payments')
      .set('x-tenant-id', 'tenant_b')
      .set('Idempotency-Key', 'shared-key')
      .send({ amount: 500, currency: 'USD' })
      .expect(201);

    expect(t1.body.id).toBe('pay_1');
    expect(t2.body.id).toBe('pay_2');
    expect(controller.executions).toBe(2);
  });
});
