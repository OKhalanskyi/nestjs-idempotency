import { randomUUID } from 'node:crypto';
import type {
  ClaimResult,
  IdempotencyStore,
  StoredIdempotencyResponse,
} from '../interfaces.js';

type Entry =
  | {
      state: 'in_progress';
      lockToken: string;
      fingerprint: string;
      expiresAt: number;
    }
  | {
      state: 'completed';
      lockToken: string;
      fingerprint: string;
      response: StoredIdempotencyResponse;
      expiresAt: number;
    };

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, Entry>();

  async claim(
    key: string,
    fingerprint: string,
    inProgressTtlMs: number,
  ): Promise<ClaimResult> {
    const now = Date.now();
    const existing = this.entries.get(key);

    if (existing && existing.expiresAt > now) {
      if (existing.state === 'in_progress') {
        return { status: 'in_progress', fingerprint: existing.fingerprint };
      }
      return {
        status: 'completed',
        fingerprint: existing.fingerprint,
        response: existing.response,
      };
    }

    const lockToken = randomUUID();
    this.entries.set(key, {
      state: 'in_progress',
      lockToken,
      fingerprint,
      expiresAt: now + inProgressTtlMs,
    });
    return { status: 'claimed', lockToken };
  }

  async complete(
    key: string,
    lockToken: string,
    fingerprint: string,
    response: StoredIdempotencyResponse,
    ttlMs: number,
  ): Promise<void> {
    const now = Date.now();
    const existing = this.entries.get(key);
    if (
      !existing ||
      existing.expiresAt <= now ||
      existing.lockToken !== lockToken
    ) {
      return;
    }
    this.entries.set(key, {
      state: 'completed',
      lockToken,
      fingerprint,
      response,
      expiresAt: now + ttlMs,
    });
  }

  async release(key: string, lockToken: string): Promise<void> {
    const existing = this.entries.get(key);
    if (
      existing &&
      existing.state === 'in_progress' &&
      existing.lockToken === lockToken
    ) {
      this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
