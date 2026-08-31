# Printing Architecture

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [ADR 0012](./adr/0012-print-queue-decoupling.md)

## 1. Goal

Print customer receipts and kitchen KOTs on cheap ESC/POS printers without coupling `OrderService` to Bluetooth, USB, LAN, or a cloud print vendor.

A printer failure must **never** un-confirm a paid order.

## 2. Port

```typescript
// DOCUMENTATION SKETCH — not application source

interface PrintAdapter {
  readonly type: 'MOCK' | 'ESC_POS_LAN' | 'LOCAL_AGENT' | 'USB' | 'BLUETOOTH';

  print(job: {
    jobId: string;
    payload: PrintPayload;
    connection: Record<string, unknown>;
  }): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }>;
}

type PrintPayload = {
  template: 'CUSTOMER_RECEIPT' | 'KITCHEN_KOT';
  locale: string;
  data: {
    orderNumber: string;
    tokenNumber: number;
    lines: Array<{ name: string; qty: number; amountPaise?: bigint }>;
    totals?: { totalPaise: bigint };
    stationName?: string;
    fulfillmentType?: string;
    paidAt?: string;
  };
};
```

`OrderService` does not call `PrintAdapter`. `PaymentFinalizationService` calls `PrintJob.enqueue` in the finalize transaction. The Printing module owns the queue.

**Print job insert vs printer I/O (M14):**

| Step | When | Failure effect |
|---|---|---|
| Insert `print_jobs` row | Inside finalize transaction | Rare DB error → **whole finalize rolls back** and retries. Not “printer offline.” Token is not left assigned without a durable job if printing is enabled. |
| Device I/O (ESC/POS) | After commit, agent/worker | Job stays QUEUED/FAILED and retries. Order stays CONFIRMED. |

A printer being powered off must never un-confirm a paid order. A failed `INSERT` is a finalize retry, not a printer outage.

## 3. Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> CLAIMED : agentClaim
  CLAIMED --> PRINTING : started
  PRINTING --> COMPLETED : ok
  PRINTING --> FAILED : error
  CLAIMED --> QUEUED : claimTimeout
  FAILED --> QUEUED : retryBackoff
  FAILED --> CANCELLED : maxAttempts_or_staff
  QUEUED --> CANCELLED : staff
```

| Field | Role |
|---|---|
| idempotency_key | First receipt = `receipt:{orderId}`; first KOT = `kot:{orderId}:{stationId}` |
| attempt_count / next_attempt_at | Backoff |
| claimed_by_device_id | Printer agent |
| reprint_of_job_id | Audit chain |

Reprints use a **new** job and key `reprint:{type}:{orderId}:{n}`. They do not reuse the original key.

## 4. Who prints

| Adapter | Where it runs | V1 priority |
|---|---|---|
| MOCK | API process | Tests / demo |
| LOCAL_AGENT | Browser or small Android/Windows agent on LAN | **Primary for restaurants** |
| ESC_POS_LAN | API process to printer IP | Optional if firewall allows |
| USB / Bluetooth | Must be local to the tablet | Via LOCAL_AGENT only |

Cloud API cannot open a Bluetooth printer under the dosa counter. Therefore the **printer agent device** is first-class (`devices.type = PRINTER_AGENT` or a kiosk/cashier that also claims jobs).

Agent loop:

1. Authenticate as device.
2. `GET /print-jobs/next` or WS `print.job.queued`.
3. Claim (`QUEUED → CLAIMED` conditional update).
4. Render ESC/POS from payload (or print raw bytes if server rendered).
5. Report COMPLETED or FAILED.

**Recommendation:** server sends structured payload; agent renders. Server remains printer-dialect light. A future cloud printer adapter can still consume the same payload.

## 5. Retry and timeout

| Parameter | Default |
|---|---|
| Claim timeout | 30s without heartbeat → back to QUEUED |
| Retry backoff | 5s, 15s, 45s, 2m, 5m |
| Max attempts | 10, then FAILED, cashier alert |
| Offline printer | Jobs sit QUEUED; order stays CONFIRMED |

Staff can reprint from cashier/admin at any time after confirm.

## 6. What gets printed

| Job type | When queued | Capability |
|---|---|---|
| CUSTOMER_RECEIPT | OrderConfirmed if `receiptPrintingEnabled` | Location + customer opt (always print vs button) |
| KITCHEN_KOT | OrderConfirmed if `kitchenPrintingEnabled` | Per station or combined |
| REPRINT_* | Staff action | Audited |

Digital receipt (`digitalReceiptEnabled`) is a notification, not a print job.

## 7. Decoupling rules

Forbidden:

- `OrderService.printReceipt()`
- Throwing from confirm because printer timed out
- Rolling back token because KOT failed
- Encoding Razorpay data in print payloads

Allowed:

- Finalize transaction inserts `print_jobs` (durable intent)
- Outbox wakes agents (`PrintRequested` does **not** insert a second job)
- Printing module reads snapshots on the job payload (do not re-price at print time)

## 8. Audit

Reprint, cancel job, change printer mapping: `audit_logs` actions `REPRINT`, `PRINTER_CONFIG_CHANGE`.

## 9. Extension

New printer = new `PrintAdapter` + `adapter_type` on `printers`. No kitchen or payment changes.
