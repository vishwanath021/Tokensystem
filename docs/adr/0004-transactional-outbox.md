# ADR 0004: Transactional outbox (no Kafka)

Status: Accepted  
Date: 2026-08-30

## Context

After commit we must notify kitchen, printers, and sockets. Doing that in-process before commit loses messages on crash. Doing it in-process after commit without a log can lose messages on crash. Kafka is operationally unjustified.

## Decision

Write `outbox_events` in the same transaction as the business write. A dispatcher polls (and may use `LISTEN/NOTIFY` as a wake-up) and invokes in-process idempotent handlers. At-least-once delivery.

Outbox is necessary for **durable side-effect intent**. It is not necessary for WebSocket fanout reliability (sockets are hints). It is necessary so we do not forget to wake printing/notification/realtime after a crash.

## Consequences

- Domain modules emit event types, not broker clients.
- Later swap dispatcher transport to Redis Streams / Rabbit / Kafka without rewriting Ordering or Payment.
- Handlers must be idempotent.
- Workers claim with `FOR UPDATE SKIP LOCKED` and `claim_until`. Multiple workers are expected.
- Kitchen task **insert** is not an outbox handler.

## Alternatives rejected

- Kafka now: cost and complexity.
- Dual write to Redis from the request thread: lost on crash.
- Only postgres triggers calling HTTP: harder to test and version.
