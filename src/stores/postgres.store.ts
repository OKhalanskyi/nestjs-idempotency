import { randomUUID } from 'node:crypto';
import type {
  ClaimResult,
  IdempotencyStore,
  StoredIdempotencyResponse,
} from '../interfaces.js';

export const DEFAULT_IDEMPOTENCY_TABLE = 'idempotency_keys';

const IDENTIFIER_PART_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Validates and double-quotes a PostgreSQL table identifier (`table` or `schema.table`)
 * so multi-schema setups work safely without risking SQL injection.
 */
export function quotePostgresTableName(tableName: string): string {
  const parts = tableName.split('.');
  if (
    parts.length < 1 ||
    parts.length > 2 ||
    parts.some((p) => !IDENTIFIER_PART_RE.test(p))
  ) {
    throw new Error(
      `Invalid PostgreSQL table identifier "${tableName}". Expected "table" or "schema.table".`,
    );
  }
  return parts.map((p) => `"${p}"`).join('.');
}

/**
 * Generates idempotent PostgreSQL DDL for the idempotency table and its expiry index.
 */
export function buildIdempotencyTableSql(
  tableName: string = DEFAULT_IDEMPOTENCY_TABLE,
): string {
  const quotedTable = quotePostgresTableName(tableName);
  const indexName = `"idx_${tableName.replace('.', '_')}_expires_at"`;

  return [
    `CREATE TABLE IF NOT EXISTS ${quotedTable} (`,
    `  key TEXT PRIMARY KEY,`,
    `  status TEXT NOT NULL,`,
    `  fingerprint TEXT NOT NULL,`,
    `  lock_token TEXT,`,
    `  response JSONB,`,
    `  expires_at TIMESTAMPTZ NOT NULL,`,
    `  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
    `);`,
    `CREATE INDEX IF NOT EXISTS ${indexName}`,
    `  ON ${quotedTable} (expires_at ASC);`,
  ].join('\n');
}

/**
 * Structural SQL query interface satisfied natively by `pg.Pool`, `pg.Client`,
 * and `createPrismaQueryable(prisma)`.
 */
export interface PostgresQueryable {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: TRow[] }>;
}

export interface PrismaRawClientLike {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export function createPrismaQueryable(
  client: PrismaRawClientLike,
): PostgresQueryable {
  return {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<{ rows: TRow[] }> {
      const rows = await client.$queryRawUnsafe<TRow[]>(sql, ...params);
      return { rows };
    },
  };
}

export interface PostgresIdempotencyStoreOptions {
  /** Connection pool or query adapter (`pg.Pool` or `createPrismaQueryable(prisma)`). */
  db: PostgresQueryable;
  /** Table name (`"idempotency_keys"` or `"public.idempotency_keys"`). */
  tableName?: string;
  /** Optional key namespace prefix prepended before storing. */
  keyPrefix?: string;
}

interface RawClaimRow {
  status: 'in_progress' | 'completed';
  fingerprint: string;
  lock_token: string | null;
  response: StoredIdempotencyResponse | string | null;
  claimed: boolean;
}

export class PostgresIdempotencyStore implements IdempotencyStore {
  private readonly db: PostgresQueryable;
  private readonly quotedTable: string;
  private readonly keyPrefix: string;

  constructor(options: PostgresIdempotencyStoreOptions) {
    this.db = options.db;
    this.quotedTable = quotePostgresTableName(
      options.tableName ?? DEFAULT_IDEMPOTENCY_TABLE,
    );
    this.keyPrefix = options.keyPrefix ?? '';
  }

  async claim(
    key: string,
    fingerprint: string,
    inProgressTtlMs: number,
  ): Promise<ClaimResult> {
    const fullKey = `${this.keyPrefix}${key}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + inProgressTtlMs);
      const lockToken = randomUUID();

      const sql = [
        `WITH upserted AS (`,
        `  INSERT INTO ${this.quotedTable} (key, status, fingerprint, lock_token, response, expires_at, updated_at)`,
        `  VALUES ($1, 'in_progress', $2, $3, NULL, $5::timestamptz, $4::timestamptz)`,
        `  ON CONFLICT (key) DO UPDATE`,
        `    SET status = 'in_progress',`,
        `        fingerprint = EXCLUDED.fingerprint,`,
        `        lock_token = EXCLUDED.lock_token,`,
        `        response = NULL,`,
        `        expires_at = EXCLUDED.expires_at,`,
        `        updated_at = EXCLUDED.updated_at`,
        `    WHERE ${this.quotedTable}.expires_at <= $4::timestamptz`,
        `  RETURNING status, fingerprint, lock_token, response, TRUE AS claimed`,
        `)`,
        `SELECT status, fingerprint, lock_token, response, claimed FROM upserted`,
        `UNION ALL`,
        `SELECT status, fingerprint, lock_token, response, FALSE AS claimed`,
        `FROM ${this.quotedTable}`,
        `WHERE key = $1`,
        `  AND NOT EXISTS (SELECT 1 FROM upserted)`,
        `LIMIT 1`,
      ].join('\n');

      const { rows } = await this.db.query<RawClaimRow>(sql, [
        fullKey,
        fingerprint,
        lockToken,
        now,
        expiresAt,
      ]);

      const row = rows[0];
      if (!row) {
        continue;
      }

      if (row.claimed) {
        return { status: 'claimed', lockToken: row.lock_token ?? lockToken };
      }

      if (row.status === 'in_progress') {
        return { status: 'in_progress', fingerprint: row.fingerprint };
      }

      const parsedResponse: StoredIdempotencyResponse =
        typeof row.response === 'string'
          ? (JSON.parse(row.response) as StoredIdempotencyResponse)
          : (row.response as StoredIdempotencyResponse);

      return {
        status: 'completed',
        fingerprint: row.fingerprint,
        response: parsedResponse,
      };
    }

    throw new Error(`Failed to claim or read idempotency key "${fullKey}"`);
  }

  async complete(
    key: string,
    lockToken: string,
    fingerprint: string,
    response: StoredIdempotencyResponse,
    ttlMs: number,
  ): Promise<void> {
    const fullKey = `${this.keyPrefix}${key}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    const sql = [
      `UPDATE ${this.quotedTable}`,
      `SET status = 'completed',`,
      `    fingerprint = $3,`,
      `    response = $4::jsonb,`,
      `    lock_token = NULL,`,
      `    expires_at = $5::timestamptz,`,
      `    updated_at = $6::timestamptz`,
      `WHERE key = $1`,
      `  AND status = 'in_progress'`,
      `  AND lock_token = $2`,
    ].join('\n');

    await this.db.query(sql, [
      fullKey,
      lockToken,
      fingerprint,
      JSON.stringify(response),
      expiresAt,
      now,
    ]);
  }

  async release(key: string, lockToken: string): Promise<void> {
    const fullKey = `${this.keyPrefix}${key}`;
    const sql = [
      `DELETE FROM ${this.quotedTable}`,
      `WHERE key = $1`,
      `  AND status = 'in_progress'`,
      `  AND lock_token = $2`,
    ].join('\n');

    await this.db.query(sql, [fullKey, lockToken]);
  }

  /** Deletes expired rows and returns the number of removed keys. */
  async pruneExpired(now: Date = new Date()): Promise<number> {
    const sql = [
      `DELETE FROM ${this.quotedTable}`,
      `WHERE expires_at <= $1::timestamptz`,
      `RETURNING key`,
    ].join('\n');

    const { rows } = await this.db.query<{ key: string }>(sql, [now]);
    return rows.length;
  }
}
