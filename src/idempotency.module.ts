import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { IDEMPOTENCY_OPTIONS, IDEMPOTENCY_STORE } from './constants.js';
import { IdempotencyInterceptor } from './idempotency.interceptor.js';
import type {
  IdempotencyModuleAsyncOptions,
  IdempotencyModuleOptions,
} from './interfaces.js';
import { MemoryIdempotencyStore } from './stores/memory.store.js';

@Module({})
export class IdempotencyModule {
  static forRoot(options: IdempotencyModuleOptions = {}): DynamicModule {
    const registerGlobalInterceptor = options.registerGlobalInterceptor ?? true;
    const isGlobal = options.isGlobal ?? true;

    const providers: Provider[] = [
      {
        provide: IDEMPOTENCY_OPTIONS,
        useValue: options,
      },
      {
        provide: IDEMPOTENCY_STORE,
        useFactory: (opts: IdempotencyModuleOptions) =>
          opts.store ?? new MemoryIdempotencyStore(),
        inject: [IDEMPOTENCY_OPTIONS],
      },
      IdempotencyInterceptor,
    ];

    if (registerGlobalInterceptor) {
      providers.push({
        provide: APP_INTERCEPTOR,
        useExisting: IdempotencyInterceptor,
      });
    }

    return {
      global: isGlobal,
      module: IdempotencyModule,
      providers,
      exports: [IDEMPOTENCY_STORE, IDEMPOTENCY_OPTIONS, IdempotencyInterceptor],
    };
  }

  static forRootAsync(options: IdempotencyModuleAsyncOptions): DynamicModule {
    const registerGlobalInterceptor = options.registerGlobalInterceptor ?? true;
    const isGlobal = options.isGlobal ?? true;

    const providers: Provider[] = [
      {
        provide: IDEMPOTENCY_OPTIONS,
        useFactory: options.useFactory,
        inject: options.inject ?? [],
      },
      {
        provide: IDEMPOTENCY_STORE,
        useFactory: (opts: IdempotencyModuleOptions) =>
          opts.store ?? new MemoryIdempotencyStore(),
        inject: [IDEMPOTENCY_OPTIONS],
      },
      IdempotencyInterceptor,
    ];

    if (registerGlobalInterceptor) {
      providers.push({
        provide: APP_INTERCEPTOR,
        useExisting: IdempotencyInterceptor,
      });
    }

    return {
      global: isGlobal,
      module: IdempotencyModule,
      imports: options.imports ?? [],
      providers,
      exports: [IDEMPOTENCY_STORE, IDEMPOTENCY_OPTIONS, IdempotencyInterceptor],
    };
  }
}
