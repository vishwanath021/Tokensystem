import { signKioskRequest } from "./hmac";
import { loadDevice, loadOrderCapability } from "./storage";

export interface ApiError {
  code: string;
  message: string;
  details?: {
    order?: CustomerOrder;
    unavailable?: Array<{ itemCatalogKey: string; reason: string }>;
  };
}

export interface CustomerPayment {
  id: string;
  status: string;
  method: string;
  amountPaise: string;
  expiresAt: string | null;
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
  providerCreateStatus?: string;
}

export interface CustomerOrder {
  id: string;
  orderNumber: string | null;
  status: string;
  channel: string;
  fulfillmentType: string | null;
  revision: number;
  subtotalPaise: string;
  taxPaise: string;
  totalPaise: string;
  tokenNumber?: number | null;
  paymentStatus?: string | null;
  statusMessage?: string | null;
  payment?: CustomerPayment | null;
  allowedPaymentMethods?: string[];
  customerPhoneEnabled?: boolean;
  contact?: {
    phoneE164: string | null;
    name: string | null;
    receiptOptIn: boolean;
    readyNotificationOptIn: boolean;
  } | null;
  items: Array<{
    id: string;
    name: string;
    variantName: string | null;
    quantity: number;
    unitPricePaise: string;
    taxPaise: string;
    lineTotalPaise: string;
    modifiers: Array<{ name: string; priceDeltaPaise: string }>;
  }>;
}

export interface PublishedCatalog {
  locationId: string;
  timezone: string;
  currency: string;
  menus: Array<{
    id: string;
    name: string;
    categories: Array<{
      id: string;
      name: string;
      items: Array<{
        id: string;
        catalogKey: string;
        name: string;
        description: string | null;
        pricePaise: string;
        available: boolean;
        soldOut: boolean;
        variants: Array<{ id: string; catalogKey: string; name: string; pricePaise: string; available: boolean }>;
        modifierGroups: Array<{
          id: string;
          catalogKey: string;
          name: string;
          minSelect: number;
          maxSelect: number;
          required: boolean;
          modifiers: Array<{
            id: string;
            catalogKey: string;
            name: string;
            priceDeltaPaise: string;
            available: boolean;
          }>;
        }>;
      }>;
    }>;
  }>;
}

export class OrderingApiError extends Error {
  constructor(readonly error: ApiError) {
    super(error.message);
    this.name = "OrderingApiError";
  }
}

/** Signed kiosk HTTP helper: HMAC over method/path/rawBody, plus order-access and optional idempotency headers. */
export async function api<T>(path: string, init?: RequestInit & { idempotencyKey?: string }): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const rawBody = typeof init?.body === "string" ? init.body : init?.body ? JSON.stringify(init.body) : "";
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  const device = loadDevice();
  if (device) {
    Object.assign(
      headers,
      await signKioskRequest({
        deviceId: device.deviceId,
        keyHex: device.deviceSigningKey,
        method,
        path: path.split("?")[0] ?? path,
        rawBody,
      }),
    );
  }
  const order = loadOrderCapability();
  if (order && !headers["x-order-access"]) {
    headers["x-order-access"] = order.orderAccessToken;
  }
  if (init?.idempotencyKey) {
    headers["idempotency-key"] = init.idempotencyKey;
  }
  const response = await fetch(path, {
    credentials: "include",
    ...init,
    headers,
    body: rawBody || undefined,
  });
  const body = (await response.json().catch(() => ({}))) as { error?: ApiError };
  if (!response.ok) {
    throw new OrderingApiError(body.error ?? { code: "INTERNAL", message: `Request failed (${response.status})` });
  }
  return body as T;
}
