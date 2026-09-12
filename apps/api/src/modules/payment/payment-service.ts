import { parseLocationCapabilities, UPI_PROVIDER_ACCOUNT_TYPES, type PaymentMethod } from "@tokensystem/shared";
import type { TenantDb } from "../../infrastructure/prisma.js";
import type { TenantRunner } from "../../infrastructure/tenant-tx.js";
import type { Clock } from "../../lib/clock.js";
import { AppError, Errors } from "../../lib/errors.js";
import { newId } from "../../lib/ids.js";
import { jsonSafe, paiseToJson } from "../menu/money.js";
import type { CreatePaymentInput, PaymentProvider, UpiAction } from "./provider.js";
import type { PaymentProviderRegistry } from "./provider-registry.js";
import { paymentError } from "./payment-errors.js";
import { mapRazorpayClientError } from "./razorpay-client.js";

const UPI_TTL_MS = 15 * 60 * 1000;
export const PROVIDER_CREATE_RECOVER_WINDOW_MS = 120_000;
export const UNCERTAIN_CREATE_INSTRUCTION = "Checking payment setup. Please wait or retry shortly.";

export interface CustomerPaymentView {
  id: string;
  status: string;
  method: string;
  amountPaise: string;
  expiresAt: string | null;
  providerCreateStatus?: string;
  action: {
    type: string;
    qrPayload?: string;
    url?: string;
    publicCredentialRef?: string;
    sessionId?: string;
    expiresAt?: string;
    label?: string;
  } | null;
  instruction: string | null;
}

interface ReservedUpi {
  ready: false;
  mode: "create" | "recover";
  paymentId: string;
  organizationId: string;
  account: { id: string; provider: string };
  createInput: CreatePaymentInput;
  startedAt: Date | null;
}

interface ReadyPayment {
  ready: true;
  view: CustomerPaymentView;
}

function asPaymentRegistry(providers: PaymentProviderRegistry | PaymentProvider): PaymentProviderRegistry {
  return "forAccount" in providers ? providers : { forAccount: () => providers };
}

/**
 * Creates a payment without holding a DB transaction across the provider HTTP call.
 * TX1 reserves the live attempt; the provider runs after commit; TX2 stores checkout data.
 */
export async function createOrderPaymentHandlingRace(
  withTenant: TenantRunner,
  clock: Clock,
  providers: PaymentProviderRegistry | PaymentProvider,
  input: {
    organizationId: string;
    locationId: string;
    orderId: string;
    method: PaymentMethod;
    requestId?: string;
  },
): Promise<CustomerPaymentView> {
  try {
    const reserved = await withTenant(input.organizationId, (tx) => reserveOrderPayment(tx, clock, input));
    if (reserved.ready) return reserved.view;
    const provider = asPaymentRegistry(providers).forAccount(reserved.account);
    if (reserved.mode === "recover") {
      const recovered = provider.findCreatedOrder ? await provider.findCreatedOrder(reserved.createInput) : null;
      if (recovered) {
        return withTenant(input.organizationId, (tx) =>
          attachProviderSession(tx, clock, reserved, recovered, provider.name, input.requestId),
        );
      }
      const started = reserved.startedAt?.getTime() ?? clock.now().getTime();
      if (clock.now().getTime() - started < PROVIDER_CREATE_RECOVER_WINDOW_MS) {
        return withTenant(input.organizationId, (tx) =>
          markProviderCreateUncertain(tx, reserved.paymentId, reserved.organizationId, "LOOKUP_UNRESOLVED"),
        );
      }
    }
    let session;
    try {
      session = await provider.createPayment(reserved.createInput);
    } catch (error) {
      const mapped = error instanceof AppError ? error : mapRazorpayClientError(error);
      if (isRetryableProviderFailure(mapped)) {
        return withTenant(input.organizationId, (tx) =>
          markProviderCreateUncertain(tx, reserved.paymentId, reserved.organizationId, mapped.code),
        );
      }
      await withTenant(input.organizationId, (tx) => markProviderCreateFailed(tx, reserved.paymentId));
      throw mapped;
    }
    return withTenant(input.organizationId, (tx) =>
      attachProviderSession(tx, clock, reserved, session, provider.name, input.requestId),
    );
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    return withTenant(input.organizationId, (tx) => resolveLivePaymentAfterRace(tx, input));
  }
}

function isRetryableProviderFailure(error: unknown): boolean {
  if (error instanceof AppError) {
    return error.code === "PAYMENT_PROVIDER_TIMEOUT" || error.code === "PAYMENT_PROVIDER_UNAVAILABLE";
  }
  return false;
}

async function resolveLivePaymentAfterRace(
  tx: TenantDb,
  input: { organizationId: string; orderId: string; method: PaymentMethod },
): Promise<CustomerPaymentView> {
  const live = await tx.payment.findFirst({
    where: { orderId: input.orderId, organizationId: input.organizationId, status: { in: ["CREATED", "PENDING"] } },
  });
  if (live && live.method === input.method) return toCustomerPayment(live);
  if (live) throw paymentError("PAYMENT_ATTEMPT_ACTIVE", "A live payment attempt already exists");
  const succeeded = await tx.payment.findFirst({
    where: { orderId: input.orderId, organizationId: input.organizationId, status: "SUCCEEDED" },
  });
  if (succeeded) throw paymentError("PAYMENT_ALREADY_SUCCEEDED", "Order already has a successful payment");
  throw paymentError("PAYMENT_PROVIDER_ERROR", "Could not create payment");
}

function isUniqueConstraintError(error: unknown): boolean {
  const candidate = error as { code?: string; message?: string };
  if (candidate.code === "P2002") return true;
  return typeof candidate.message === "string" && /unique constraint|payments_one_live_attempt/i.test(candidate.message);
}

/** Validates the order and inserts or reuses the single live attempt. Called from createOrderPaymentHandlingRace TX1. */
export async function reserveOrderPayment(
  tx: TenantDb,
  clock: Clock,
  input: {
    organizationId: string;
    locationId: string;
    orderId: string;
    method: PaymentMethod;
    requestId?: string;
  },
): Promise<ReadyPayment | ReservedUpi> {
  const order = await tx.order.findFirst({
    where: { id: input.orderId, organizationId: input.organizationId, locationId: input.locationId },
  });
  if (!order) throw Errors.notFound();
  const existing = await tx.payment.findMany({
    where: { orderId: order.id, organizationId: order.organizationId },
  });
  if (existing.some((row) => row.status === "SUCCEEDED") || order.status === "CONFIRMED") {
    throw paymentError("PAYMENT_ALREADY_SUCCEEDED", "Order already has a successful payment");
  }
  if (order.status === "EXPIRED") throw paymentError("ORDER_PAYMENT_EXPIRED", "Order payment window expired");
  if (order.status !== "AWAITING_PAYMENT") {
    throw paymentError("PAYMENT_NOT_PAYABLE", "Payment can only be created for a placed unpaid order");
  }
  if (order.totalPaise <= 0n) throw Errors.validation("Order total is not payable");

  const settings = await tx.locationSettings.findFirst({
    where: { locationId: order.locationId, organizationId: order.organizationId },
  });
  if (!settings) throw Errors.notFound("Location settings not found");
  const capabilities = parseLocationCapabilities(settings.capabilities);
  if (input.method === "CASH" && !capabilities.cashEnabled) {
    throw paymentError("PAYMENT_METHOD_DISABLED", "Cash is not enabled");
  }
  if (input.method === "UPI" && !capabilities.upiEnabled) {
    throw paymentError("PAYMENT_METHOD_DISABLED", "UPI is not enabled");
  }

  const live = existing.find((row) => row.status === "CREATED" || row.status === "PENDING");
  if (live && live.method !== input.method) {
    throw paymentError("PAYMENT_ATTEMPT_ACTIVE", "A live payment attempt already exists");
  }
  if (live && live.method === "CASH") return { ready: true, view: toCustomerPayment(live) };
  if (input.method === "CASH") {
    const created = await tx.payment.create({
      data: {
        id: newId(),
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        locationId: order.locationId,
        orderId: order.id,
        method: "CASH",
        provider: "MANUAL",
        status: "PENDING",
        amountPaise: order.totalPaise,
        idempotencyKey: newId(),
        correlationId: input.requestId ?? null,
      },
    });
    await tx.outboxEvent.create({
      data: {
        id: newId(),
        organizationId: order.organizationId,
        locationId: order.locationId,
        aggregateType: "payment",
        aggregateId: created.id,
        eventType: "PaymentCreated",
        payload: jsonSafe({ paymentId: created.id, orderId: order.id, method: "CASH" }),
        correlationId: input.requestId ?? null,
      },
    });
    return { ready: true, view: toCustomerPayment(created) };
  }

  const account = await resolveUpiAccount(tx, order.organizationId, order.locationId, settings.providerAccountId);
  if (live && live.providerOrderId) {
    return { ready: true, view: toCustomerPayment(live) };
  }
  if (live && (live.providerCreateStatus === "UNCERTAIN" || live.providerCreateStatus === "IN_FLIGHT")) {
    return toReservedUpi(live, account, "recover");
  }
  const paymentId = live?.id ?? newId();
  const payment =
    live ??
    (await tx.payment.create({
      data: {
        id: paymentId,
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        locationId: order.locationId,
        orderId: order.id,
        method: "UPI",
        provider: account.provider === "MOCK" ? "MOCK_UPI" : account.provider,
        status: "CREATED",
        amountPaise: order.totalPaise,
        providerAccountId: account.id,
        providerCreateStatus: "IN_FLIGHT",
        providerCreateStartedAt: clock.now(),
        providerCreateLastError: null,
        idempotencyKey: paymentId,
        correlationId: input.requestId ?? null,
      },
    }));
  if (live) {
    await tx.payment.update({
      where: { id: live.id },
      data: {
        providerCreateStatus: "IN_FLIGHT",
        providerCreateStartedAt: live.providerCreateStartedAt ?? clock.now(),
        providerCreateLastError: null,
      },
    });
  }
  return {
    ready: false,
    mode: "create",
    paymentId: payment.id,
    organizationId: order.organizationId,
    account: { id: account.id, provider: account.provider },
    startedAt: payment.providerCreateStartedAt ?? clock.now(),
    createInput: {
      paymentId: payment.id,
      orderId: order.id,
      organizationId: order.organizationId,
      locationId: order.locationId,
      providerAccountId: account.id,
      amount: { currency: "INR", paise: order.totalPaise },
      method: "UPI",
      description: order.orderNumber ?? order.id,
      idempotencyKey: payment.idempotencyKey,
      returnUrls: { success: "https://tokensystem.local/pay/success", failure: "https://tokensystem.local/pay/failure" },
    },
  };
}

/** Stores provider checkout data after the network call. Called from createOrderPaymentHandlingRace TX2. */
export async function attachProviderSession(
  tx: TenantDb,
  clock: Clock,
  reserved: ReservedUpi,
  session: { providerPaymentId: string; providerOrderId?: string; action: UpiAction },
  providerName: string,
  requestId?: string,
) {
  const current = await tx.payment.findFirst({
    where: { id: reserved.paymentId, organizationId: reserved.organizationId },
  });
  if (!current) throw paymentError("PAYMENT_NOT_PAYABLE", "Payment attempt was not found");
  if (current.status === "PENDING" && current.providerOrderId) return toCustomerPayment(current);
  if (current.status !== "CREATED" && current.status !== "PENDING") {
    throw paymentError("PAYMENT_ATTEMPT_ACTIVE", "Payment attempt is no longer live");
  }
  const label = session.action.type === "CHECKOUT" ? providerName : "MOCK";
  const expiresAt = new Date(clock.now().getTime() + UPI_TTL_MS);
  const updated = await tx.payment.update({
    where: { id: current.id },
    data: {
      status: "PENDING",
      providerPaymentId: session.providerPaymentId,
      providerOrderId: session.providerOrderId ?? session.providerPaymentId,
      providerCreateStatus: "ATTACHED",
      providerCreateLastError: null,
      providerCreateRetryAfter: null,
      actionPayload: jsonSafe({ ...session.action, label }),
      expiresAt,
    },
  });
  const already = await tx.outboxEvent.findFirst({
    where: { organizationId: reserved.organizationId, aggregateId: updated.id, eventType: "PaymentCreated" },
  });
  if (!already) {
    await tx.outboxEvent.create({
      data: {
        id: newId(),
        organizationId: reserved.organizationId,
        locationId: updated.locationId,
        aggregateType: "payment",
        aggregateId: updated.id,
        eventType: "PaymentCreated",
        payload: jsonSafe({ paymentId: updated.id, orderId: updated.orderId, method: "UPI" }),
        correlationId: requestId ?? null,
      },
    });
  }
  return toCustomerPayment(updated);
}

/** Marks a non-retryable provider create failure so a replacement live attempt can be created. */
export async function markProviderCreateFailed(tx: TenantDb, paymentId: string) {
  await tx.payment.updateMany({
    where: { id: paymentId, status: "CREATED" },
    data: {
      status: "FAILED",
      failureCode: "PROVIDER_CREATE_FAILED",
      failureMessage: "Provider create failed",
      providerCreateStatus: "FAILED",
    },
  });
}

/**
 * Records create uncertainty after timeout or unresolved lookup. Payment stays unpaid; no second live row.
 */
export async function markProviderCreateUncertain(
  tx: TenantDb,
  paymentId: string,
  organizationId: string,
  errorCode: string,
) {
  const updated = await tx.payment.update({
    where: { id: paymentId },
    data: {
      providerCreateStatus: "UNCERTAIN",
      providerCreateLastError: errorCode.slice(0, 80),
      providerCreateRetryAfter: null,
    },
  });
  if (updated.organizationId !== organizationId) {
    throw paymentError("PAYMENT_NOT_PAYABLE", "Payment organization mismatch");
  }
  return toCustomerPayment(updated);
}

function toReservedUpi(
  payment: {
    id: string;
    organizationId: string;
    orderId: string;
    locationId: string;
    amountPaise: bigint;
    providerAccountId: string | null;
    idempotencyKey: string;
    providerCreateStartedAt: Date | null;
  },
  account: { id: string; provider: string },
  mode: "create" | "recover",
): ReservedUpi {
  return {
    ready: false,
    mode,
    paymentId: payment.id,
    organizationId: payment.organizationId,
    account: { id: account.id, provider: account.provider },
    startedAt: payment.providerCreateStartedAt,
    createInput: {
      paymentId: payment.id,
      orderId: payment.orderId,
      organizationId: payment.organizationId,
      locationId: payment.locationId,
      providerAccountId: payment.providerAccountId ?? account.id,
      amount: { currency: "INR", paise: payment.amountPaise },
      method: "UPI",
      description: payment.orderId,
      idempotencyKey: payment.idempotencyKey,
      returnUrls: { success: "https://tokensystem.local/pay/success", failure: "https://tokensystem.local/pay/failure" },
    },
  };
}

/**
 * Staff-safe uncertain/in-flight create rows for a location. No secrets; used by admin watch list.
 */
export async function listProviderCreateWatch(
  tx: TenantDb,
  organizationId: string,
  locationId: string,
) {
  const rows = await tx.payment.findMany({
    where: {
      organizationId,
      locationId,
      providerCreateStatus: { in: ["UNCERTAIN", "IN_FLIGHT"] },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    include: { order: { select: { orderNumber: true } } },
  });
  return rows.map((row) => ({
    paymentId: row.id,
    orderNumber: row.order.orderNumber,
    provider: row.provider,
    providerCreateStatus: row.providerCreateStatus,
    ageMs: Date.now() - (row.providerCreateStartedAt ?? row.createdAt).getTime(),
    lastError: row.providerCreateLastError,
  }));
}

export async function resolveUpiAccount(
  tx: TenantDb,
  organizationId: string,
  locationId: string,
  settingsAccountId: string | null,
) {
  if (settingsAccountId) {
    const account = await tx.providerAccount.findFirst({
      where: { id: settingsAccountId, organizationId, status: "ACTIVE" },
    });
    if (account) return account;
  }
  const locationAccount = await tx.providerAccount.findFirst({
    where: {
      organizationId,
      locationId,
      status: "ACTIVE",
      provider: { in: [...UPI_PROVIDER_ACCOUNT_TYPES] },
    },
  });
  if (locationAccount) return locationAccount;
  const orgDefault = await tx.providerAccount.findFirst({
    where: {
      organizationId,
      locationId: null,
      status: "ACTIVE",
      provider: { in: [...UPI_PROVIDER_ACCOUNT_TYPES] },
    },
  });
  if (!orgDefault) throw paymentError("PAYMENT_PROVIDER_ERROR", "No UPI provider account is configured");
  return orgDefault;
}

export function toCustomerPayment(row: {
  id: string;
  status: string;
  method: string;
  amountPaise: bigint;
  expiresAt: Date | null;
  actionPayload: unknown;
  providerCreateStatus?: string;
}): CustomerPaymentView {
  const raw =
    row.method === "UPI" && row.actionPayload && typeof row.actionPayload === "object"
      ? (row.actionPayload as {
          type: string;
          qrPayload?: string;
          url?: string;
          publicCredentialRef?: string;
          sessionId?: string;
          expiresAt?: string;
          label?: string;
        })
      : null;
  const action = raw
    ? {
        type: raw.type,
        qrPayload: raw.qrPayload,
        url: raw.url,
        publicCredentialRef: raw.publicCredentialRef,
        sessionId: raw.sessionId,
        expiresAt: raw.expiresAt,
        label: raw.label ?? (raw.type === "CHECKOUT" ? "RAZORPAY" : "MOCK"),
      }
    : null;
  const uncertain =
    row.method === "UPI" &&
    (row.providerCreateStatus === "UNCERTAIN" || (row.providerCreateStatus === "IN_FLIGHT" && !action));
  return {
    id: row.id,
    status: row.status,
    method: row.method,
    amountPaise: paiseToJson(row.amountPaise),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    providerCreateStatus: row.providerCreateStatus,
    action,
    instruction: row.method === "CASH" ? "Pay at cashier" : uncertain ? UNCERTAIN_CREATE_INSTRUCTION : null,
  };
}

