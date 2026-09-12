/**
 * Short-lived, single-purpose device WebSocket tickets.
 *
 * Browser WS APIs cannot set HMAC headers. Do not put device signatures in the
 * WS URL. Issue a ticket over authenticated HTTPS (Phase 1 HMAC headers +
 * request.rawBody), then connect with only `ticket` + `locationId`.
 *
 * WS upgrade itself is GET with an empty body. Ticket consume does not HMAC
 * the upgrade. Staff cookie WS is unchanged.
 */
import {
  DEVICE_WS_TICKET_PURPOSES,
  DEVICE_WS_TICKET_TTL_MS,
  type DeviceWsTicketPurpose,
} from "@tokensystem/shared";
import type { BootstrapLookups } from "../../infrastructure/bootstrap.js";
import type { TenantDb } from "../../infrastructure/prisma.js";
import type { TenantRunner } from "../../infrastructure/tenant-tx.js";
import type { Clock } from "../../lib/clock.js";
import { hashToken, randomBytesBuf } from "../../lib/crypto.js";
import { Errors } from "../../lib/errors.js";
import { newId } from "../../lib/ids.js";
import type { AuthenticatedDevice } from "../device/device-service.js";
import { requireDeviceType } from "../device/device-auth.js";
import { stationIdFromDeviceConfig } from "./station-service.js";

export { DEVICE_WS_TICKET_TTL_MS };

const PURPOSE_DEVICE_TYPE: Record<DeviceWsTicketPurpose, "KITCHEN_DISPLAY" | "TOKEN_DISPLAY"> = {
  KITCHEN_WS: "KITCHEN_DISPLAY",
  TOKEN_DISPLAY_WS: "TOKEN_DISPLAY",
};

export function parseWsTicketPurpose(value: unknown): DeviceWsTicketPurpose {
  if (typeof value === "string" && (DEVICE_WS_TICKET_PURPOSES as readonly string[]).includes(value)) {
    return value as DeviceWsTicketPurpose;
  }
  throw Errors.validation("Invalid WebSocket ticket purpose");
}

export async function issueDeviceWsTicket(
  tx: TenantDb,
  clock: Clock,
  device: AuthenticatedDevice,
  purpose: DeviceWsTicketPurpose,
): Promise<{ ticket: string; expiresAt: string; purpose: DeviceWsTicketPurpose; expiresInSeconds: number }> {
  requireDeviceType(device, [PURPOSE_DEVICE_TYPE[purpose]]);
  const row = await tx.device.findFirst({
    where: { id: device.deviceId, organizationId: device.organizationId },
  });
  if (!row || row.status === "REVOKED") {
    throw Errors.authentication("Device revoked");
  }
  const stationId = purpose === "KITCHEN_WS" ? stationIdFromDeviceConfig(row.config) : null;
  const ticket = randomBytesBuf(32).toString("base64url");
  const expiresAt = new Date(clock.now().getTime() + DEVICE_WS_TICKET_TTL_MS);
  await tx.deviceWsTicket.create({
    data: {
      id: newId(),
      organizationId: device.organizationId,
      locationId: device.locationId,
      deviceId: device.deviceId,
      deviceType: device.type,
      purpose,
      stationId,
      ticketHash: hashToken(ticket),
      expiresAt,
    },
  });
  return {
    ticket,
    expiresAt: expiresAt.toISOString(),
    purpose,
    expiresInSeconds: Math.floor(DEVICE_WS_TICKET_TTL_MS / 1000),
  };
}

export async function consumeDeviceWsTicket(
  bootstrap: BootstrapLookups,
  withTenant: TenantRunner,
  clock: Clock,
  input: { ticket: string; purpose: DeviceWsTicketPurpose; locationId: string },
): Promise<{
  organizationId: string;
  locationId: string;
  deviceId: string;
  deviceType: string;
  stationId: string | null;
}> {
  if (!input.ticket || input.ticket.length < 16) {
    throw Errors.authentication("WebSocket ticket required");
  }
  const found = await bootstrap.lookupDeviceWsTicketByHash(hashToken(input.ticket));
  if (!found) throw Errors.authentication("Invalid WebSocket ticket");
  if (found.consumed_at) throw Errors.authentication("WebSocket ticket already used");
  if (found.expires_at <= clock.now()) throw Errors.authentication("WebSocket ticket expired");
  if (found.purpose !== input.purpose) {
    throw Errors.authorization("WebSocket ticket purpose mismatch");
  }
  if (found.location_id !== input.locationId) {
    throw Errors.authorization("WebSocket ticket location mismatch");
  }

  return withTenant(found.organization_id, async (tx) => {
    const device = await tx.device.findFirst({
      where: { id: found.device_id, organizationId: found.organization_id },
    });
    if (!device || device.status === "REVOKED") {
      throw Errors.authentication("Device revoked");
    }
    const consumed = await tx.deviceWsTicket.updateMany({
      where: {
        id: found.id,
        organizationId: found.organization_id,
        consumedAt: null,
        expiresAt: { gt: clock.now() },
      },
      data: { consumedAt: clock.now() },
    });
    if (consumed.count !== 1) {
      throw Errors.authentication("WebSocket ticket already used");
    }
    return {
      organizationId: found.organization_id,
      locationId: found.location_id,
      deviceId: found.device_id,
      deviceType: found.device_type,
      stationId: found.station_id,
    };
  });
}
