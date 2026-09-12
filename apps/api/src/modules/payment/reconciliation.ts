import type { TenantDb } from "../../infrastructure/prisma.js";
import type { TenantRunner } from "../../infrastructure/tenant-tx.js";
import type { Clock } from "../../lib/clock.js";
import pino from "pino";
import { sha256Hex } from "../../lib/crypto.js";
import { newId } from "../../lib/ids.js";
import { jsonSafe } from "../menu/money.js";
import { finalizeCapturedPayment } from "./finalization-service.js";
import { lockOrderThenPayments } from "./locks.js";
import type { PaymentProvider } from "./provider.js";
import type { PaymentProviderRegistry } from "./provider-registry.js";

const log = pino({ level: process.env.LOG_LEVEL ?? "silent" });

function asRegistry(provider: PaymentProvider | PaymentProviderRegistry): PaymentProviderRegistry {
  return "forAccount" in provider ? provider : { forAccount: () => provider };
}

export interface ReconcileCandidate {
  id: string;
  organizationId: string;
  provider: string;
  providerAccountId: string;
  providerPaymentId: string | null;
  providerOrderId: string | null;
}

/**
 * Lists immutable provider refs for pending/orphan UPI rows. Called as reconciliation TX1; no HTTP.
 */
export async function listReconcileCandidates(
  tx: TenantDb,
  organizationId: string,
  clock: Clock,
  olderThanMs: number,
): Promise<ReconcileCandidate[]> {
  const cutoff = new Date(clock.now().getTime() - olderThanMs);
  const pending = await tx.payment.findMany({
    where: {
      organizationId,
      method: "UPI",
      status: { in: ["CREATED", "PENDING"] },
      OR: [{ providerPaymentId: { not: null } }, { providerOrderId: { not: null } }],
      failureCode: null,
      createdAt: { lt: cutoff },
    },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const orphans = await tx.payment.findMany({
    where: { organizationId, status: "SUCCEEDED", order: { status: "AWAITING_PAYMENT" } },
    take: 20,
  });
  return [...pending, ...orphans]
    .filter((row) => row.providerAccountId && (row.providerPaymentId || row.providerOrderId))
    .map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      provider: row.provider,
      providerAccountId: row.providerAccountId!,
      providerPaymentId: row.providerPaymentId,
      providerOrderId: row.providerOrderId,
    }));
}

/**
 * Re-reads the payment and applies a provider status after HTTP. Called as reconciliation TX2.
 */
export async function applyReconciledProviderStatus(
  tx: TenantDb,
  clock: Clock,
  organizationId: string,
  paymentId: string,
  status: { status: "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED"; amountPaise?: bigint },
): Promise<{ finalized: boolean }> {
  const payment = await tx.payment.findFirst({
    where: { id: paymentId, organizationId },
  });
  if (!payment) return { finalized: false };
  await lockOrderThenPayments(tx, organizationId, payment.orderId);
  const locked = await tx.payment.findFirst({ where: { id: paymentId, organizationId } });
  if (!locked) return { finalized: false };
  if (
    locked.status === "SUCCEEDED" ||
    locked.status === "SUCCEEDED_DUPLICATE" ||
    locked.status === "CAPTURED_MISMATCH"
  ) {
    return { finalized: false };
  }
  if (status.status === "SUCCEEDED") {
    await tx.paymentEvent.create({
      data: {
        id: newId(),
        organizationId,
        paymentId: payment.id,
        source: "POLL",
        type: "reconciliation.succeeded",
        payloadHash: sha256Hex(`${locked.id}:SUCCEEDED`),
        rawSanitizedJson: jsonSafe({ status: status.status, amountPaise: status.amountPaise?.toString() }),
      },
    });
    await finalizeCapturedPayment(tx, clock, locked.id, {
      organizationId,
      capturedAmountPaise: status.amountPaise ?? locked.amountPaise,
      actorType: "SYSTEM",
      source: "POLL",
    });
    return { finalized: true };
  }
  if ((status.status === "FAILED" || status.status === "CANCELLED") && (locked.status === "CREATED" || locked.status === "PENDING")) {
    await tx.payment.update({
      where: { id: locked.id },
      data: { status: status.status, failureCode: status.status },
    });
  }
  return { finalized: false };
}

/**
 * Recovers missed captures without holding a tenant transaction across provider HTTP.
 * TX1 lists ids; each Razorpay GET runs outside a TX; TX2 re-reads and may finalizeCapturedPayment.
 */
export async function reconcilePendingPayments(
  withTenant: TenantRunner,
  clock: Clock,
  provider: PaymentProvider | PaymentProviderRegistry,
  organizationId: string,
  olderThanMs = 2 * 60 * 1000,
) {
  const registry = asRegistry(provider);
  const candidates = await withTenant(organizationId, (tx) =>
    listReconcileCandidates(tx, organizationId, clock, olderThanMs),
  );
  let finalized = 0;
  for (const candidate of candidates) {
    const adapter = registry.forAccount({ provider: candidate.provider });
    let status;
    try {
      status = await adapter.getPaymentStatus({
        organizationId: candidate.organizationId,
        providerAccountId: candidate.providerAccountId,
        providerPaymentId: candidate.providerPaymentId ?? undefined,
        providerOrderId: candidate.providerOrderId ?? undefined,
      });
    } catch {
      log.warn(
        {
          provider: candidate.provider,
          paymentId: candidate.id,
          providerPaymentId: candidate.providerPaymentId,
          providerOrderId: candidate.providerOrderId,
        },
        "reconciliation provider query failed",
      );
      continue;
    }
    try {
      const result = await withTenant(organizationId, (tx) =>
        applyReconciledProviderStatus(tx, clock, organizationId, candidate.id, status),
      );
      if (result.finalized) finalized += 1;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "40P01" || code === "P2034" || /deadlock/i.test(String((error as Error).message))) {
        continue;
      }
      throw error;
    }
  }
  return { scanned: candidates.length, finalized };
}
