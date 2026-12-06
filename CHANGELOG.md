# Changelog

## 0.2.0 (2026-12-06)

- Added `PostgresIdempotencyStore` (single-roundtrip atomic CTE `INSERT ... ON CONFLICT DO UPDATE` claim, `lock_token` fencing, `pruneExpired()`, `buildIdempotencyTableSql()` DDL helper, and `createPrismaQueryable()` adapter).
- Improved response header capture across both `@nestjs/platform-express` and `@nestjs/platform-fastify` (`reply.getHeader` and `reply.raw.getHeader`).
- Added dedicated Fastify (`NestFastifyApplication` + `app.inject`) HTTP integration test suite.
- Upgraded GitHub Actions npm publish workflow for native OIDC Trusted Publishing with SLSA provenance.

## 0.1.0 (2026-12-06)

- Initial release with `@Idempotent()`, `IdempotencyModule`, `IdempotencyInterceptor`, `RedisIdempotencyStore` (Lua `EVAL`), and `MemoryIdempotencyStore`.
