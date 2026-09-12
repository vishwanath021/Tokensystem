import { signDeviceRequest } from "./hmac";
import { loadDevice } from "./storage";

export interface TokenDisplayState {
  locationId: string;
  serverTime: string;
  voiceAnnouncementEnabled: boolean;
  preparingTokens: Array<{ orderId: string; orderNumber: string | null; tokenNumber: number; status: "PREPARING" }>;
  readyTokens: Array<{
    orderId: string;
    orderNumber: string | null;
    tokenNumber: number;
    status: "READY";
    readyAt: string;
  }>;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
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
      await signDeviceRequest({
        deviceId: device.deviceId,
        keyHex: device.deviceSigningKey,
        method,
        path: path.split("?")[0] ?? path,
        rawBody,
      }),
    );
  }
  const response = await fetch(path, { ...init, headers, body: rawBody || undefined });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `Request failed (${response.status})`);
  }
  return body as T;
}
