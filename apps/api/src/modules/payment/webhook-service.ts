import type { TenantDb } from "../../infrastructure/prisma.js";
import type { Clock } from "../../lib/clock.js";
import { sha256Hex } from "../../lib/crypto.js";
import { newId } from "../../lib/ids.js";
import { jsonSafe } from "../menu/money.js";
import { finalizeCapturedPayment } from "./finalization-service.js";
import { lockOrderThenPayments } from "./locks.js";
import { paymentError } from "./payment-errors.js";
import type { NormalizedPaymentEvent } from "./provider.js";

export const WEBHOOK_MAX_BODY_BYTES = 256 * 1024;

/** Records a provider event in the durable inbox (unique per account + event id). First step of webhook handling before business effects. */
export async function upsertWebhookInbox(
  tx: TenantDb,
  input: {
    organizationId: string;
    providerAccountId: string;
    provider: string;
    event: NormalizedPaymentEvent;
  },
): Promise<{ id: string; processedAt: Date | null }> {
  const payloadHash = sha256Hex(JSON.stringify(input.event.payloadSanitized ?? {}));
  const inserted = await tx.$queryRaw<Array<{ id: string; processed_at: Date | null }>>`
    INSERT INTO inbox_events (
      id, organization_id, provider_account_id, provider, provider_event_id, event_type,
      provider_payment_id, normalized_status, payload_hash, received_at
    )
    VALUES (
      ${newId()}::uuid,
      ${input.organizationId}::uuid,
      ${input.providerAccountId}::uuid,
      ${input.provider},
      ${input.event.eventId},
      ${input.event.eventType},
      ${input.event.providerPaymentId},
      ${input.event.status},
      ${payloadHash},
      now()
    )
    ON CONFLICT (provider_account_id, provider_event_id) DO NOTHING
    RETURNING id, processed_at
  `;
  if (inserted[0]) return { id: inserted[0].id, processedAt: inserted[0].processed_at };
  const existing = await tx.inboxEvent.findFirst({
    where: { providerAccountId: input.providerAccountId, providerEventId: input.event.eventId },
  });
  if (!existing) throw paymentError("PAYMENT_PROVIDER_ERROR", "Inbox event could not be recorded");
  return { id: existing.id, processedAt: existing.processedAt };
}

/** Applies a stored inbox event: success goes through finalizeCapturedPayment. Triggered after inbox upsert when processed_at is still null. */
export async function applyRecordedWebhook(
  tx: TenantDb,
  clock: Clock,
  input: {
    organizationId: string;
    providerAccountId: string;
    inboxId: string;
    event: NormalizedPaymentEvent;
    requestId?: string;
  },
): Promise<{ duplicate: boolean; paymentId: string | null; finalized?: string }> {
  const locked = await tx.$queryRaw<Array<{ id: string; processed_at: Date | null }>>`
    SELECT id, processed_at
    FROM inbox_events
    WHERE id = ${input.inboxId}::uuid
      AND organization_id = ${input.organizationId}::uuid
    FOR UPDATE
  `;
  const inbox = locked[0];
  if (!inbox) throw paymentError("PAYMENT_PROVIDER_ERROR", "Inbox event was not found");
  if (inbox.processed_at) {
    return { duplicate: true, paymentId: null, finalized: "already" };
  }

  const payloadHash = sha256Hex(JSON.stringify(input.event.payloadSanitized ?? {}));
  const payment = await findPaymentForProviderEvent(tx, input.organizationId, input.providerAccountId, input.event);
  if (payment) {
    await tx.inboxEvent.update({
      where: { id: inbox.id },
      data: { locationId: payment.locationId },
    });
  }
  if (!payment) {
    throw paymentError("PAYMENT_NOT_PAYABLE", "Payment for webhook was not found");
  }
  if (payment.organizationId !== input.organizationId) {
    throw paymentError("WEBHOOK_INVALID", "Payment organization does not match provider account");
  }

  await tx.paymentEvent.create({
    data: {
      id: newId(),
      organizationId: input.organizationId,
      paymentId: payment.id,
      source: "WEBHOOK",
      providerEventId: input.event.eventId,
      type: input.event.eventType,
      payloadHash,
      rawSanitizedJson: jsonSafe(input.event.payloadSanitized),
    },
  });

  if (input.event.status === "FAILED" || input.event.status === "CANCELLED") {
    if (payment.status === "CREATED" || payment.status === "PENDING") {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: input.event.status, failureCode: input.event.status },
      });
      await tx.outboxEvent.create({
        data: {
          id: newId(),
          organizationId: input.organizationId,
          locationId: payment.locationId,
          aggregateType: "payment",
          aggregateId: payment.id,
          eventType: "PaymentFailed",
          payload: jsonSafe({ paymentId: payment.id, status: input.event.status }),
          correlationId: input.requestId ?? null,
        },
      });
    }
    await markInboxProcessed(tx, clock, inbox.id, payment.locationId);
    return { duplicate: false, paymentId: payment.id };
  }

  if (input.event.status === "SUCCEEDED") {
    await lockOrderThenPayments(tx, input.organizationId, payment.orderId);
    if (input.event.providerPaymentId.startsWith("pay_") && payment.providerPaymentId !== input.event.providerPaymentId) {
      await tx.payment.update({
        where: { id: payment.id },
        data: { providerPaymentId: input.event.providerPaymentId },
      });
    }
    const result = await finalizeCapturedPayment(tx, clock, payment.id, {
      organizationId: input.organizationId,
      capturedAmountPaise: input.event.amountPaise,
      actorType: "PROVIDER",
      requestId: input.requestId,
      source: "WEBHOOK",
    });
    await markInboxProcessed(tx, clock, inbox.id, payment.locationId);
    return { duplicate: false, paymentId: payment.id, finalized: result.kind };
  }

  await markInboxProcessed(tx, clock, inbox.id, payment.locationId);
  return { duplicate: false, paymentId: payment.id };
}

export async function recordInboxProcessingError(
  tx: TenantDb,
  organizationId: string,
  inboxId: string,
  message: string,
) {
  const sanitized = sanitizeProcessingError(message);
  await tx.inboxEvent.updateMany({
    where: { id: inboxId, organizationId, processedAt: null },
    data: { processingError: sanitized },
  });
}

function markInboxProcessed(tx: TenantDb, clock: Clock, inboxId: string, locationId: string) {
  return tx.inboxEvent.update({
    where: { id: inboxId },
    data: { processedAt: clock.now(), processingError: null, locationId },
  });
}

/** Resolves a webhook to exactly one local attempt. Called from applyRecordedWebhook; >1 match fails safe. */
export async function findPaymentForProviderEvent(
  tx: TenantDb,
  organizationId: string,
  providerAccountId: string,
  event: Pick<NormalizedPaymentEvent, "providerPaymentId" | "providerOrderId">,
) {
  const matches = await tx.payment.findMany({
    where: {
      organizationId,
      providerAccountId,
      OR: [
        { providerPaymentId: event.providerPaymentId },
        ...(event.providerOrderId ? [{ providerOrderId: event.providerOrderId }] : []),
        { providerOrderId: event.providerPaymentId },
      ],
    },
    take: 3,
  });
  if (matches.length > 1) {
    throw paymentError("PAYMENT_PROVIDER_IDENTITY_AMBIGUOUS", "Multiple payments match this provider identity");
  }
  return matches[0] ?? null;
}

/** True when PostgreSQL/Prisma aborted the tenant TX on a deadlock. Used to retry webhook apply once. */
export function isDeadlockError(error: unknown): boolean {
  const candidate = error as { code?: string; message?: string };
  return candidate.code === "40P01" || candidate.code === "P2034" || /deadlock/i.test(candidate.message ?? "");
}

export function sanitizeProcessingError(message: string): string {
  return message
    .replace(/Bearer\s+\S+/gi, "[redacted]")
    .replace(/(secret|signature|authorization|password|token)=?\S*/gi, "[redacted]")
    .slice(0, 200);
}
