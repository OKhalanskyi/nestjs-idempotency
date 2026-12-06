import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Optional,
  UnprocessableEntityException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { from, of, throwError, type Observable } from 'rxjs';
import { catchError, finalize, mergeMap } from 'rxjs/operators';
import {
  DEFAULT_HEADER_NAME,
  DEFAULT_IN_PROGRESS_TTL_MS,
  DEFAULT_MAX_KEY_LENGTH,
  DEFAULT_REPLAYED_HEADER,
  DEFAULT_TTL_MS,
  IDEMPOTENCY_METADATA,
  IDEMPOTENCY_OPTIONS,
  IDEMPOTENCY_STORE,
} from './constants.js';
import { createRequestFingerprint } from './fingerprint.js';
import type {
  IdempotencyModuleOptions,
  IdempotencyStore,
  IdempotentRouteOptions,
} from './interfaces.js';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    @Inject(Reflector)
    private readonly reflector: Reflector,
    @Inject(IDEMPOTENCY_STORE)
    private readonly store: IdempotencyStore,
    @Optional()
    @Inject(IDEMPOTENCY_OPTIONS)
    private readonly moduleOptions: IdempotencyModuleOptions = {},
  ) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const routeOptions = this.reflector.getAllAndOverride<
      IdempotentRouteOptions | undefined
    >(IDEMPOTENCY_METADATA, [context.getHandler(), context.getClass()]);

    if (!routeOptions) {
      return next.handle();
    }

    const http = context.switchToHttp();
    const req = http.getRequest<Record<string, any>>();
    const res = http.getResponse<Record<string, any>>();

    const headerName = (
      routeOptions.headerName ??
      this.moduleOptions.headerName ??
      DEFAULT_HEADER_NAME
    ).toLowerCase();

    const rawHeader = this.readRequestHeader(req, headerName);
    const required =
      routeOptions.required ?? this.moduleOptions.required ?? false;

    if (rawHeader === undefined) {
      if (required) {
        throw new BadRequestException(
          `Missing required "${headerName}" header`,
        );
      }
      return next.handle();
    }

    if (Array.isArray(rawHeader)) {
      throw new BadRequestException(
        `Multiple "${headerName}" header values are not allowed`,
      );
    }

    const idempotencyKey = String(rawHeader).trim();
    const maxKeyLength =
      this.moduleOptions.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;

    if (idempotencyKey.length === 0) {
      throw new BadRequestException(`"${headerName}" header must not be empty`);
    }
    if (idempotencyKey.length > maxKeyLength) {
      throw new BadRequestException(
        `"${headerName}" header exceeds maximum length of ${maxKeyLength} characters`,
      );
    }

    const scope = this.moduleOptions.scopeResolver
      ? await this.moduleOptions.scopeResolver(context)
      : undefined;
    const storageKey = scope ? `${scope}:${idempotencyKey}` : idempotencyKey;

    const fingerprint = this.moduleOptions.fingerprintBuilder
      ? await this.moduleOptions.fingerprintBuilder(context)
      : createRequestFingerprint(
          String(req.method ?? 'POST'),
          String(req.originalUrl ?? req.url ?? '/'),
          req.body,
        );

    const ttlMs =
      routeOptions.ttlMs ?? this.moduleOptions.ttlMs ?? DEFAULT_TTL_MS;
    const inProgressTtlMs =
      routeOptions.inProgressTtlMs ??
      this.moduleOptions.inProgressTtlMs ??
      DEFAULT_IN_PROGRESS_TTL_MS;

    const claim = await this.store.claim(
      storageKey,
      fingerprint,
      inProgressTtlMs,
    );

    if (claim.status === 'in_progress') {
      if (claim.fingerprint !== fingerprint) {
        throw new UnprocessableEntityException(
          'Idempotency-Key is already in use with a different request payload',
        );
      }
      throw new ConflictException(
        'A request with this Idempotency-Key is currently being processed',
      );
    }

    if (claim.status === 'completed') {
      if (claim.fingerprint !== fingerprint) {
        throw new UnprocessableEntityException(
          'Idempotency-Key cannot be reused with a different request payload',
        );
      }

      if (claim.response.headers) {
        for (const [name, value] of Object.entries(claim.response.headers)) {
          this.setResponseHeader(res, name, value);
        }
      }

      const replayedHeader =
        this.moduleOptions.replayedHeader === undefined
          ? DEFAULT_REPLAYED_HEADER
          : this.moduleOptions.replayedHeader;
      if (replayedHeader) {
        this.setResponseHeader(res, replayedHeader, 'true');
      }

      this.setStatusCode(res, claim.response.statusCode);
      return of(claim.response.body);
    }

    const { lockToken } = claim;
    let settled = false;

    return next.handle().pipe(
      mergeMap(async (body) => {
        settled = true;
        const statusCode = this.getStatusCode(res);
        const headers = this.captureHeaders(
          res,
          this.moduleOptions.replayHeaders,
        );
        await this.store.complete(
          storageKey,
          lockToken,
          fingerprint,
          headers ? { statusCode, body, headers } : { statusCode, body },
          ttlMs,
        );
        return body;
      }),
      catchError((err) => {
        settled = true;
        return from(
          this.store.release(storageKey, lockToken).catch(() => undefined),
        ).pipe(mergeMap(() => throwError(() => err)));
      }),
      finalize(() => {
        if (!settled) {
          void this.store.release(storageKey, lockToken).catch(() => undefined);
        }
      }),
    );
  }

  private readRequestHeader(
    req: Record<string, any>,
    lowerCaseName: string,
  ): string | string[] | undefined {
    const headers = req?.headers;
    if (!headers || typeof headers !== 'object') {
      return undefined;
    }
    if (lowerCaseName in headers) {
      return headers[lowerCaseName];
    }
    for (const [key, val] of Object.entries(headers)) {
      if (key.toLowerCase() === lowerCaseName) {
        return val as string | string[] | undefined;
      }
    }
    return undefined;
  }

  private getStatusCode(res: Record<string, any>): number {
    return typeof res?.statusCode === 'number' ? res.statusCode : 200;
  }

  private setStatusCode(res: Record<string, any>, code: number): void {
    if (typeof res?.status === 'function') {
      res.status(code);
    } else if (typeof res?.code === 'function') {
      res.code(code);
    } else if (res) {
      res.statusCode = code;
    }
  }

  private setResponseHeader(
    res: Record<string, any>,
    name: string,
    value: string,
  ): void {
    if (typeof res?.setHeader === 'function') {
      res.setHeader(name, value);
    } else if (typeof res?.header === 'function') {
      res.header(name, value);
    }
  }

  private captureHeaders(
    res: Record<string, any>,
    names?: string[],
  ): Record<string, string> | undefined {
    if (!names || names.length === 0) {
      return undefined;
    }
    const readHeader =
      typeof res?.getHeader === 'function'
        ? (n: string) => res.getHeader(n) ?? res.raw?.getHeader?.(n)
        : typeof res?.raw?.getHeader === 'function'
          ? (n: string) => res.raw.getHeader(n)
          : null;
    if (!readHeader) {
      return undefined;
    }
    const captured: Record<string, string> = {};
    for (const name of names) {
      const val = readHeader(name);
      if (typeof val === 'string' || typeof val === 'number') {
        captured[name] = String(val);
      }
    }
    return Object.keys(captured).length > 0 ? captured : undefined;
  }
}
