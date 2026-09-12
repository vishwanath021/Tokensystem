import type { PrismaClient } from "@prisma/client";
import type { AppConfig } from "../lib/config.js";
import type { Clock } from "../lib/clock.js";
import type { AppLogger } from "../lib/logger.js";
import type { BootstrapLookups } from "../infrastructure/bootstrap.js";
import type { TenantRunner } from "../infrastructure/tenant-tx.js";
import type { MemoryRateLimiter } from "../infrastructure/rate-limit.js";
import { createBootstrapLookups } from "../infrastructure/bootstrap.js";
import { createTenantRunner } from "../infrastructure/tenant-tx.js";
import { MemoryRateLimiter as RateLimiter } from "../infrastructure/rate-limit.js";
import { createMenuRealtimeHub, type MenuRealtimeHub } from "../modules/menu/realtime-hub.js";
import { createKitchenRealtimeHub, type KitchenRealtimeHub } from "../modules/kitchen/realtime-hub.js";
import { createPrismaMockProviderStore } from "../infrastructure/mock-provider-state.js";
import { createRazorpayCredentialLoader } from "../infrastructure/razorpay-credentials.js";
import { MockUpiPaymentProvider } from "../modules/payment/mock-upi-provider.js";
import { createFetchRazorpayClient, type RazorpayClient } from "../modules/payment/razorpay-client.js";
import { RazorpayPaymentProvider } from "../modules/payment/razorpay-provider.js";
import { createPaymentProviderRegistry, type PaymentProviderRegistry } from "../modules/payment/provider-registry.js";

export interface AppContext {
  config: AppConfig;
  prisma: PrismaClient;
  clock: Clock;
  logger: AppLogger;
  bootstrap: BootstrapLookups;
  withTenant: TenantRunner;
  rateLimiter: MemoryRateLimiter;
  menuRealtime: MenuRealtimeHub;
  kitchenRealtime: KitchenRealtimeHub;
  mockUpi: MockUpiPaymentProvider;
  razorpay: RazorpayPaymentProvider;
  paymentProviders: PaymentProviderRegistry;
}

declare module "fastify" {
  interface FastifyInstance {
    context: AppContext;
  }
}

export function assembleAppContext(input: {
  config: AppConfig;
  prisma: PrismaClient;
  clock: Clock;
  logger: AppLogger;
  rateLimiter?: MemoryRateLimiter;
  razorpayClient?: RazorpayClient;
}): AppContext {
  const mockUpi = new MockUpiPaymentProvider(createPrismaMockProviderStore(input.prisma));
  const razorpay = new RazorpayPaymentProvider(
    input.razorpayClient ?? createFetchRazorpayClient(),
    createRazorpayCredentialLoader(input.prisma),
  );
  return {
    config: input.config,
    prisma: input.prisma,
    clock: input.clock,
    logger: input.logger,
    bootstrap: createBootstrapLookups(input.prisma),
    withTenant: createTenantRunner(input.prisma),
    rateLimiter: input.rateLimiter ?? new RateLimiter(input.clock),
    menuRealtime: createMenuRealtimeHub(),
    kitchenRealtime: createKitchenRealtimeHub(),
    mockUpi,
    razorpay,
    paymentProviders: createPaymentProviderRegistry({ mockUpi, razorpay }),
  };
}
