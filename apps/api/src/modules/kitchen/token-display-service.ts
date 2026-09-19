import { parseLocationCapabilities, TOKEN_DISPLAY_READY_WINDOW_MS } from "@tokensystem/shared";
import type { TenantDb } from "../../infrastructure/prisma.js";
import type { Clock } from "../../lib/clock.js";
import { Errors } from "../../lib/errors.js";

export async function getTokenDisplay(
  tx: TenantDb,
  clock: Clock,
  input: { organizationId: string; locationId: string },
) {
  const location = await tx.location.findFirst({
    where: { id: input.locationId, organizationId: input.organizationId },
    include: { settings: true },
  });
  if (!location) throw Errors.notFound();

  const preparing = await tx.order.findMany({
    where: {
      organizationId: input.organizationId,
      locationId: input.locationId,
      OR: [
        { status: "PREPARING" },
        { status: "CONFIRMED", kitchenTasks: { some: { status: "IN_PROGRESS" } } },
      ],
    },
    include: { tokens: true },
    orderBy: { confirmedAt: "asc" },
    take: 50,
  });
  const ready = await tx.order.findMany({
    where: { organizationId: input.organizationId, locationId: input.locationId, status: "READY" },
    include: {
      tokens: true,
      statusHistory: { where: { toStatus: "READY" }, orderBy: { createdAt: "desc" }, take: 1 },
    },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });
  const now = clock.now().getTime();
  const capabilities = parseLocationCapabilities(location.settings?.capabilities);
  return {
    locationId: input.locationId,
    serverTime: clock.now().toISOString(),
    readyWindowMs: TOKEN_DISPLAY_READY_WINDOW_MS,
    voiceAnnouncementEnabled: capabilities.voiceAnnouncementEnabled,
    preparingTokens: preparing
      .map((order) => ({
        orderId: order.id,
        orderNumber: order.orderNumber,
        tokenNumber: order.tokens[0]?.tokenNumber ?? null,
        status: "PREPARING" as const,
      }))
      .filter((row) => row.tokenNumber != null),
    readyTokens: ready
      .map((order) => {
        const readyAt = order.statusHistory[0]?.createdAt ?? order.updatedAt;
        return {
          orderId: order.id,
          orderNumber: order.orderNumber,
          tokenNumber: order.tokens[0]?.tokenNumber ?? null,
          status: "READY" as const,
          readyAt: readyAt.toISOString(),
          displayExpiresAt: new Date(readyAt.getTime() + TOKEN_DISPLAY_READY_WINDOW_MS).toISOString(),
        };
      })
      .filter(
        (row) =>
          row.tokenNumber != null && now - new Date(row.readyAt).getTime() <= TOKEN_DISPLAY_READY_WINDOW_MS,
      ),
  };
}
