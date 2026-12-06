import { randomUUID } from 'node:crypto';
import type {
  ClaimResult,
  IdempotencyStore,
  StoredIdempotencyResponse,
} from '../interfaces.js';

/**
 * Minimal structural interface satisfied by `ioredis` (`Redis` / `Cluster`).
 */
export interface RedisEvalClient {
  eval(
    script: string,
    numkeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

export interface RedisIdempotencyStoreOptions {
  /**
   * Key prefix prepended to all idempotency records in Redis.
   * @default 'idempotency:'
   */
  keyPrefix?: string;
}

interface SerializedRecord {
  state: 'in_progress' | 'completed';
  lockToken: string;
  fingerprint: string;
  response?: StoredIdempotencyResponse;
}

const CLAIM_SCRIPT = `
local existing = redis.call('GET', KEYS[1])
if existing then
  return {0, existing}
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
return {1, ''}
`;

const COMPLETE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, parsed = pcall(cjson.decode, raw)
if not ok or parsed.lockToken ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'PX', tonumber(ARGV[3]))
return 1
`;

const RELEASE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, parsed = pcall(cjson.decode, raw)
if not ok or parsed.state ~= 'in_progress' or parsed.lockToken ~= ARGV[1] then
  return 0
end
return redis.call('DEL', KEYS[1])
`;

export class RedisIdempotencyStore implements IdempotencyStore {
  private readonly keyPrefix: string;

  constructor(
    private readonly client: RedisEvalClient,
    options: RedisIdempotencyStoreOptions = {},
  ) {
    this.keyPrefix = options.keyPrefix ?? 'idempotency:';
  }

  private formatKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async claim(
    key: string,
    fingerprint: string,
    inProgressTtlMs: number,
  ): Promise<ClaimResult> {
    const lockToken = randomUUID();
    const initial: SerializedRecord = {
      state: 'in_progress',
      lockToken,
      fingerprint,
    };

    const result = (await this.client.eval(
      CLAIM_SCRIPT,
      1,
      this.formatKey(key),
      JSON.stringify(initial),
      inProgressTtlMs,
    )) as [number, string];

    if (result[0] === 1) {
      return { status: 'claimed', lockToken };
    }

    const parsed = JSON.parse(result[1]) as SerializedRecord;
    if (parsed.state === 'in_progress' || !parsed.response) {
      return { status: 'in_progress', fingerprint: parsed.fingerprint };
    }
    return {
      status: 'completed',
      fingerprint: parsed.fingerprint,
      response: parsed.response,
    };
  }

  async complete(
    key: string,
    lockToken: string,
    fingerprint: string,
    response: StoredIdempotencyResponse,
    ttlMs: number,
  ): Promise<void> {
    const completed: SerializedRecord = {
      state: 'completed',
      lockToken,
      fingerprint,
      response,
    };
    await this.client.eval(
      COMPLETE_SCRIPT,
      1,
      this.formatKey(key),
      lockToken,
      JSON.stringify(completed),
      ttlMs,
    );
  }

  async release(key: string, lockToken: string): Promise<void> {
    await this.client.eval(
      RELEASE_SCRIPT,
      1,
      this.formatKey(key),
      lockToken,
    );
  }
}
