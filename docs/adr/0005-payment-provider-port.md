# ADR 0005: PaymentProvider port

Status: Accepted  
Date: 2026-08-30

## Context

V1 may start on Mock, then Razorpay or Cashfree. Order rules must not import SDKs.

## Decision

Payment domain depends on a `PaymentProvider` port: `createPayment`, `getPaymentStatus`, `verifyWebhook`, `refundPayment`. Adapters implement it.

`verifyWebhook` returns `NormalizedPaymentEvent` whose `eventId` is either the provider’s native event id or `sha256(provider|providerAccountId|providerPaymentId|status|amountPaise|eventType)`. Inbox uniqueness is `(provider_account_id, eventId)`, not provider-global.

`CheckoutService` and `PaymentFinalizationService` talk to the Payment **module**. Ordering does not import Payment. Checkout `UpiAction.CHECKOUT` carries only `publicCredentialRef` + `sessionId`, not a Razorpay option bag.

Merchant configuration is `provider_accounts` + `secret_ref`, not env-only global keys.

## Consequences

- New PSP = new adapter + config.
- Webhook verification stays in the adapter (signatures differ).
- Tests run on Mock.

## Alternatives rejected

- Strategy switch/case on provider inside OrderService.
- Client-side only Razorpay checkout as source of truth.
