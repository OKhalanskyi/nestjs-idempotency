import { describe, expect, it } from 'vitest';
import {
  canonicalizeValue,
  createRequestFingerprint,
  MemoryIdempotencyStore,
  RedisIdempotencyStore,
  type RedisEvalClient,
} from '../src/index.js';

class FakeRedisEvalClient implements RedisEvalClient {
  private readonly kv = new Map<string, { value: string; expiresAt: number }>();

  private getValid(key: string): string | null {
    const entry = this.kv.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.kv.delete(key);
      return null;
    }
    return entry.value;
  }

  async eval(
    script: string,
    _numkeys: number,
    ...args: (string | number)[]
  ): Promise<unknown> {
    const key = String(args[0]);

    if (script.includes('return {1')) {
      const existing = this.getValid(key);
      if (existing) {
        return [0, existing];
      }
      this.kv.set(key, {
        value: String(args[1]),
        expiresAt: Date.now() + Number(args[2]),
      });
      return [1, ''];
    }

    if (script.includes("parsed.state ~= 'in_progress'")) {
      const raw = this.getValid(key);
      if (!raw) return 0;
      const parsed = JSON.parse(raw);
      if (parsed.state !== 'in_progress' || parsed.lockToken !== args[1]) {
        return 0;
      }
      this.kv.delete(key);
      return 1;
    }

    const raw = this.getValid(key);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    if (parsed.lockToken !== args[1]) {
      return 0;
    }
    this.kv.set(key, {
      value: String(args[2]),
      expiresAt: Date.now() + Number(args[3]),
    });
    return 1;
  }
}

describe('canonicalizeValue & createRequestFingerprint', () => {
  it('produces identical fingerprints regardless of object key order', () => {
    const fp1 = createRequestFingerprint('post', '/v1/charges', {
      currency: 'USD',
      amount: 2500,
      metadata: { b: 2, a: 1 },
    });
    const fp2 = createRequestFingerprint('POST', '/v1/charges', {
      amount: 2500,
      metadata: { a: 1, b: 2 },
      currency: 'USD',
    });

    expect(fp1).toBe(fp2);
  });

  it('distinguishes different methods, paths, or body values', () => {
    const base = createRequestFingerprint('POST', '/v1/charges', { amount: 10 });
    expect(
      createRequestFingerprint('PUT', '/v1/charges', { amount: 10 }),
    ).not.toBe(base);
    expect(
      createRequestFingerprint('POST', '/v1/refunds', { amount: 10 }),
    ).not.toBe(base);
    expect(
      createRequestFingerprint('POST', '/v1/charges', { amount: 20 }),
    ).not.toBe(base);
    expect(canonicalizeValue([1, 2])).not.toBe(canonicalizeValue([2, 1]));
  });
});

describe('MemoryIdempotencyStore & RedisIdempotencyStore lockToken fencing', () => {
  for (const [label, createStore] of [
    ['MemoryIdempotencyStore', () => new MemoryIdempotencyStore()],
    [
      'RedisIdempotencyStore',
      () => new RedisIdempotencyStore(new FakeRedisEvalClient()),
    ],
  ] as const) {
    it(`${label}: fences stale lockTokens on complete and release`, async () => {
      const store = createStore();

      const first = await store.claim('k1', 'fp-1', 5);
      expect(first.status).toBe('claimed');
      if (first.status !== 'claimed') return;

      await new Promise((resolve) => setTimeout(resolve, 15));

      const second = await store.claim('k1', 'fp-1', 5000);
      expect(second.status).toBe('claimed');
      if (second.status !== 'claimed') return;

      // Stale worker #1 must not release or overwrite worker #2's active lock
      await store.release('k1', first.lockToken);
      await store.complete(
        'k1',
        first.lockToken,
        'fp-1',
        { statusCode: 200, body: { stale: true } },
        5000,
      );

      const duringSecond = await store.claim('k1', 'fp-1', 5000);
      expect(duringSecond).toEqual({ status: 'in_progress', fingerprint: 'fp-1' });

      // Active worker #2 completes cleanly
      await store.complete(
        'k1',
        second.lockToken,
        'fp-1',
        { statusCode: 201, body: { ok: true } },
        5000,
      );

      const replayed = await store.claim('k1', 'fp-1', 5000);
      expect(replayed).toEqual({
        status: 'completed',
        fingerprint: 'fp-1',
        response: { statusCode: 201, body: { ok: true } },
      });
    });
  }
});
