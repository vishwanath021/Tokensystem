import { randomUUID } from "node:crypto";
import { loadConfig } from "./lib/config.js";
import { systemClock } from "./lib/clock.js";
import { createLogger } from "./lib/logger.js";
import { createPrismaClient } from "./infrastructure/prisma.js";
import { claimOutboxEvents, processClaimedEvents } from "./infrastructure/outbox-claim.js";
import { cleanupExpiredCatalogSessions } from "./infrastructure/catalog-session-cleanup.js";
import { cleanupExpiredOrderDrafts } from "./infrastructure/order-draft-cleanup.js";
import { sweepPaymentExpiry, sweepPaymentReconciliation } from "./infrastructure/payment-sweep.js";
import { handleKitchenOutboxEvent, recoverUnprovisionedKitchenOrders } from "./infrastructure/kitchen-recovery.js";
import { cleanupExpiredReplays } from "./infrastructure/replay-cleanup.js";
import { createTenantRunner } from "./infrastructure/tenant-tx.js";
import { createPrismaMockProviderStore } from "./infrastructure/mock-provider-state.js";
import { createRazorpayCredentialLoader } from "./infrastructure/razorpay-credentials.js";
import { MockUpiPaymentProvider } from "./modules/payment/mock-upi-provider.js";
import { createFetchRazorpayClient } from "./modules/payment/razorpay-client.js";
import { RazorpayPaymentProvider } from "./modules/payment/razorpay-provider.js";
import { createPaymentProviderRegistry } from "./modules/payment/provider-registry.js";
import { processNotificationJobs } from "./modules/notification/notification-worker.js";
import { claimNotificationJobs } from "./infrastructure/notification-claim.js";
import { createMockNotificationProviders } from "./modules/notification/provider.js";

const CLAIM_SECONDS = 30;
const BATCH = 20;

async function main() {
  const config = loadConfig();
  const logger = createLogger(config);
  const prisma = createPrismaClient(config.DATABASE_URL);
  const withTenant = createTenantRunner(prisma);
  const mockUpi = new MockUpiPaymentProvider(createPrismaMockProviderStore(prisma));
  const razorpay = new RazorpayPaymentProvider(createFetchRazorpayClient(), createRazorpayCredentialLoader(prisma));
  const paymentProviders = createPaymentProviderRegistry({ mockUpi, razorpay });
  const notificationProviders = createMockNotificationProviders();
  const workerId = `worker-${randomUUID()}`;

  logger.info({ workerId }, "outbox worker started");

  /** One worker cycle: claim outbox, kitchen provision, expiry, reconciliation, and recovery. */
  const tick = async () => {
    const claimed = await claimOutboxEvents(prisma, {
      limit: BATCH,
      workerId,
      claimSeconds: CLAIM_SECONDS,
    });
    if (claimed.length > 0) {
      const result = await processClaimedEvents(prisma, claimed, async (event) => {
        if (event.event_type === "MenuPublished" || event.event_type === "ItemAvailabilityChanged") {
          logger.info(
            {
              eventType: event.event_type,
              eventId: event.id,
              locationId: event.location_id,
              aggregateId: event.aggregate_id,
            },
            "menu outbox accepted",
          );
        }
        await handleKitchenOutboxEvent(withTenant, systemClock, event);
      });
      logger.info({ workerId, claimed: claimed.length, ...result }, "outbox batch");
    }
    await cleanupExpiredReplays(prisma);
    await cleanupExpiredCatalogSessions(prisma);
    await cleanupExpiredOrderDrafts(prisma);
    await sweepPaymentExpiry(prisma, withTenant, systemClock);
    await sweepPaymentReconciliation(prisma, withTenant, systemClock, paymentProviders);
    await recoverUnprovisionedKitchenOrders(prisma, withTenant, systemClock);
    const notificationClaimed = await claimNotificationJobs(prisma, {
      limit: BATCH,
      workerId,
      now: systemClock.now(),
    });
    if (notificationClaimed.length > 0) {
      const result = await processNotificationJobs(
        withTenant,
        systemClock,
        notificationClaimed,
        notificationProviders,
      );
      logger.info({ workerId, claimed: notificationClaimed.length, ...result }, "notification batch");
    }
  };

  const loop = async () => {
    while (true) {
      try {
        await tick();
      } catch (error) {
        logger.error({ err: error }, "outbox tick failed");
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };

  process.on("SIGINT", async () => {
    await prisma.$disconnect();
    process.exit(0);
  });

  await loop();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
