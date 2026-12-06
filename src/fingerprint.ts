import { createHash } from 'node:crypto';

export function canonicalizeValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return JSON.stringify({
      $bytes: Buffer.from(value).toString('base64'),
    });
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const entries = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalizeValue(record[key])}`,
    );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function createRequestFingerprint(
  method: string,
  path: string,
  body: unknown,
): string {
  const hash = createHash('sha256');
  hash.update(method.toUpperCase());
  hash.update('\n');
  hash.update(path);
  hash.update('\n');
  hash.update(canonicalizeValue(body));
  return hash.digest('hex');
}
