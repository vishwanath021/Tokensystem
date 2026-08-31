# ADR 0001: Modular monolith

Status: Accepted  
Date: 2026-08-30

## Context

The product has many capabilities (order, pay, token, kitchen, print) that must stay consistent under lunch-rush concurrency. The team is small. Operations should run on one VM and Docker Compose.

## Decision

Build one Fastify process with internal modules and a single PostgreSQL database. Do not introduce microservices, Kafka, or Kubernetes in V1.

## Consequences

- Confirmation of payment + token + kitchen tasks can be one transaction.
- Deployment and debugging stay simple.
- A module can be extracted later if load or team size demands it, because ports and event names are stable.

## Alternatives rejected

- Microservices per domain: distributed transactions for tokens would be worse than the problem.
- Serverless per function: websocket + outbox + long webhook work poorly without extra glue.
