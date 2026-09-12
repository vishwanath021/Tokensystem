import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { clientIp, hashedRatePart } from "../../infrastructure/rate-limit.js";
import { isAllowedOrigin } from "../../lib/csrf.js";
import { Errors } from "../../lib/errors.js";
import { requireDeviceType } from "../device/device-auth.js";
import { authenticateDeviceRequest, type AuthenticatedDevice } from "../device/device-service.js";
import { COOKIE_NAME, loadStaffFromSession } from "../identity/staff-auth.js";
import { requireAnyPermission, requireLocationAccess } from "../identity/permissions.js";
import type { UserAuthContext } from "../identity/can-access-location.js";
import { kitchenError } from "./kitchen-errors.js";
import { fanoutKitchenOutboxEvent } from "./realtime-hub.js";
import {
  assignDeviceStation,
  createStation,
  listStations,
  stationIdFromDeviceConfig,
  updateStation,
} from "./station-service.js";
import { createRoute, deleteRoute, listRoutes } from "./routing-service.js";
import { completeKitchenTask, listKitchenTasks, serializeKitchenTask, startKitchenTask } from "./task-service.js";
import type { KitchenAuthContext } from "./task-service.js";
import { getTokenDisplay } from "./token-display-service.js";
import { consumeDeviceWsTicket, issueDeviceWsTicket, parseWsTicketPurpose } from "./ws-ticket-service.js";

const uuid = z.string().uuid();

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw Errors.validation("Invalid request", result.error.flatten());
  }
  return result.data;
}

function requestPath(request: FastifyRequest): string {
  return request.url.split("?")[0] ?? request.url;
}

function deviceHeaders(request: FastifyRequest) {
  const headerId = request.headers["x-device-id"];
  const headerTs = request.headers["x-device-ts"];
  const headerSign = request.headers["x-device-sign"];
  if (typeof headerId === "string" && typeof headerTs === "string" && typeof headerSign === "string") {
    return { deviceId: headerId, timestamp: headerTs, signature: headerSign };
  }
  return null;
}

function requestQuery(request: FastifyRequest) {
  return new URL(request.url, "http://localhost").searchParams;
}

function rejectDeviceHmacQuery(request: FastifyRequest) {
  const query = requestQuery(request);
  if (query.has("x-device-id") || query.has("x-device-ts") || query.has("x-device-sign")) {
    throw Errors.authentication("Device HMAC query authentication is not accepted");
  }
}

async function requireStaff(app: FastifyInstance, request: FastifyRequest) {
  const token = request.cookies[COOKIE_NAME];
  if (!token) throw Errors.authentication();
  return loadStaffFromSession(app.context.bootstrap, app.context.withTenant, app.context.clock, token);
}

async function authenticateOptionalDevice(app: FastifyInstance, request: FastifyRequest, path = requestPath(request)) {
  const headers = deviceHeaders(request);
  if (!headers) return null;
  const rawBody = request.rawBody ?? "";
  return authenticateDeviceRequest(app.context.bootstrap, app.context.withTenant, app.context.config, app.context.clock, {
    ...headers,
    method: request.method,
    path,
    rawBody,
  });
}

function kitchenMutateKeys(app: FastifyInstance, request: FastifyRequest, locationId: string) {
  const limiter = app.context.rateLimiter;
  return [
    { key: `kitchen:ip:${hashedRatePart(clientIp(request))}`, policy: limiter.limits.kitchenMutateUser },
    { key: `kitchen:loc:${hashedRatePart(locationId)}`, policy: limiter.limits.kitchenMutateLocation },
  ];
}

async function kitchenAuthFromDevice(
  app: FastifyInstance,
  device: AuthenticatedDevice,
  locationId: string,
): Promise<KitchenAuthContext> {
  requireDeviceType(device, ["KITCHEN_DISPLAY"]);
  if (device.locationId !== locationId) {
    throw kitchenError("KITCHEN_TASK_FORBIDDEN", "Device location mismatch");
  }
  const stationId = await app.context.withTenant(device.organizationId, async (tx) => {
    const row = await tx.device.findFirst({
      where: { id: device.deviceId, organizationId: device.organizationId },
    });
    return stationIdFromDeviceConfig(row?.config);
  });
  return {
    organizationId: device.organizationId,
    locationId: device.locationId,
    stationId,
    actor: { type: "DEVICE", id: device.deviceId },
    canSeeAllStations: false,
  };
}

async function kitchenAuthFromStaff(
  app: FastifyInstance,
  user: UserAuthContext,
  locationId: string,
  permission: "kitchen.read" | "kitchen.work",
): Promise<KitchenAuthContext> {
  requireAnyPermission(user, permission, "kitchen.manage", "kitchen.task.write");
  await app.context.withTenant(user.organizationId, async (tx) => {
    const location = await tx.location.findFirst({
      where: { id: locationId, organizationId: user.organizationId },
    });
    if (!location) throw Errors.notFound();
    requireLocationAccess(user, location);
  });
  return {
    organizationId: user.organizationId,
    locationId,
    stationId: null,
    actor: { type: "STAFF", id: user.userId },
    canSeeAllStations: true,
  };
}

async function kitchenAuthForLocation(
  app: FastifyInstance,
  request: FastifyRequest,
  locationId: string,
  permission: "kitchen.read" | "kitchen.work",
): Promise<KitchenAuthContext> {
  const device = await authenticateOptionalDevice(app, request);
  if (device) return kitchenAuthFromDevice(app, device, locationId);
  return kitchenAuthFromStaff(app, await requireStaff(app, request), locationId, permission);
}

async function kitchenAuthForTask(
  app: FastifyInstance,
  request: FastifyRequest,
  taskId: string,
): Promise<{ auth: KitchenAuthContext; locationId: string }> {
  const device = await authenticateOptionalDevice(app, request);
  if (device) {
    requireDeviceType(device, ["KITCHEN_DISPLAY"]);
    const task = await app.context.withTenant(device.organizationId, (tx) =>
      tx.kitchenTask.findFirst({ where: { id: taskId, organizationId: device.organizationId } }),
    );
    if (!task) throw kitchenError("KITCHEN_TASK_NOT_FOUND", "Kitchen task not found");
    const auth = await kitchenAuthFromDevice(app, device, task.locationId);
    return { auth, locationId: task.locationId };
  }
  const user = await requireStaff(app, request);
  const task = await app.context.withTenant(user.organizationId, (tx) =>
    tx.kitchenTask.findFirst({ where: { id: taskId, organizationId: user.organizationId } }),
  );
  if (!task) throw kitchenError("KITCHEN_TASK_NOT_FOUND", "Kitchen task not found");
  const auth = await kitchenAuthFromStaff(app, user, task.locationId, "kitchen.work");
  return { auth, locationId: task.locationId };
}

function fanoutIds(app: FastifyInstance, events: Array<{ id: string; eventType: string; locationId: string | null; organizationId: string; aggregateId: string; payload: unknown }>) {
  for (const event of events) {
    fanoutKitchenOutboxEvent(app.context.kitchenRealtime, event);
  }
}

export function registerKitchenRoutes(app: FastifyInstance) {
  app.get("/locations/:locationId/kitchen/stations", async (request) => {
    const params = parse(z.object({ locationId: uuid }), request.params);
    const user = await requireStaff(app, request);
    return app.context.withTenant(user.organizationId, (tx) => listStations(tx, user, params.locationId));
  });

  app.post("/locations/:locationId/kitchen/stations", async (request) => {
    const params = parse(z.object({ locationId: uuid }), request.params);
    const body = parse(
      z.object({
        code: z.string().min(1).max(32),
        name: z.string().min(1).max(80),
        displayOrder: z.number().int().optional(),
        isDefault: z.boolean().optional(),
        isRequiredForReady: z.boolean().optional(),
      }),
      request.body,
    );
    const user = await requireStaff(app, request);
    const keys = kitchenMutateKeys(app, request, params.locationId);
    app.context.rateLimiter.assertAllowed(keys);
    const created = await app.context.withTenant(user.organizationId, (tx) =>
      createStation(tx, user, params.locationId, { ...body, requestId: request.requestId }),
    );
    app.context.rateLimiter.hit(keys);
    return created;
  });

  app.patch("/locations/:locationId/kitchen/stations/:stationId", async (request) => {
    const params = parse(z.object({ locationId: uuid, stationId: uuid }), request.params);
    const body = parse(
      z.object({
        name: z.string().min(1).max(80).optional(),
        displayOrder: z.number().int().optional(),
        isActive: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        isRequiredForReady: z.boolean().optional(),
      }),
      request.body,
    );
    const user = await requireStaff(app, request);
    const keys = kitchenMutateKeys(app, request, params.locationId);
    app.context.rateLimiter.assertAllowed(keys);
    const updated = await app.context.withTenant(user.organizationId, (tx) =>
      updateStation(tx, user, params.locationId, params.stationId, { ...body, requestId: request.requestId }),
    );
    app.context.rateLimiter.hit(keys);
    return updated;
  });

  app.get("/locations/:locationId/kitchen/routes", async (request) => {
    const params = parse(z.object({ locationId: uuid }), request.params);
    const user = await requireStaff(app, request);
    return app.context.withTenant(user.organizationId, (tx) => listRoutes(tx, user, params.locationId));
  });

  app.post("/locations/:locationId/kitchen/routes", async (request) => {
    const params = parse(z.object({ locationId: uuid }), request.params);
    const body = parse(
      z.object({
        itemCatalogKey: uuid,
        variantCatalogKey: uuid.nullable().optional(),
        stationId: uuid,
        required: z.boolean().optional(),
        displayOrder: z.number().int().optional(),
      }),
      request.body,
    );
    const user = await requireStaff(app, request);
    const keys = kitchenMutateKeys(app, request, params.locationId);
    app.context.rateLimiter.assertAllowed(keys);
    const created = await app.context.withTenant(user.organizationId, (tx) =>
      createRoute(tx, user, params.locationId, { ...body, requestId: request.requestId }),
    );
    app.context.rateLimiter.hit(keys);
    return created;
  });

  app.delete("/locations/:locationId/kitchen/routes/:routeId", async (request) => {
    const params = parse(z.object({ locationId: uuid, routeId: uuid }), request.params);
    const user = await requireStaff(app, request);
    const keys = kitchenMutateKeys(app, request, params.locationId);
    app.context.rateLimiter.assertAllowed(keys);
    const deleted = await app.context.withTenant(user.organizationId, (tx) =>
      deleteRoute(tx, user, params.locationId, params.routeId, request.requestId),
    );
    app.context.rateLimiter.hit(keys);
    return deleted;
  });

  app.patch("/devices/:deviceId/station", async (request) => {
    const params = parse(z.object({ deviceId: uuid }), request.params);
    const body = parse(z.object({ stationId: uuid.nullable() }), request.body);
    const user = await requireStaff(app, request);
    return app.context.withTenant(user.organizationId, (tx) =>
      assignDeviceStation(tx, user, params.deviceId, body.stationId, request.requestId),
    );
  });

  app.get("/locations/:locationId/kitchen/tasks", async (request) => {
    const params = parse(z.object({ locationId: uuid }), request.params);
    const query = parse(
      z.object({
        stationId: uuid.optional(),
        status: z.string().optional(),
      }),
      request.query,
    );
    const auth = await kitchenAuthForLocation(app, request, params.locationId, "kitchen.read");
    const statuses = query.status ? query.status.split(",").map((value) => value.trim()).filter(Boolean) : undefined;
    const tasks = await app.context.withTenant(auth.organizationId, (tx) =>
      listKitchenTasks(tx, auth, { stationId: query.stationId, statuses }),
    );
    return { tasks: tasks.map(serializeKitchenTask) };
  });

  app.post("/kitchen/tasks/:taskId/start", async (request) => {
    const params = parse(z.object({ taskId: uuid }), request.params);
    const { auth, locationId } = await kitchenAuthForTask(app, request, params.taskId);
    const keys = kitchenMutateKeys(app, request, locationId);
    app.context.rateLimiter.assertAllowed(keys);
    const result = await app.context.withTenant(auth.organizationId, async (tx) => {
      const started = await startKitchenTask(tx, app.context.clock, auth, params.taskId);
      const outbox = started.events.length
        ? await tx.outboxEvent.findMany({ where: { id: { in: started.events } } })
        : [];
      return { ...started, outbox };
    });
    app.context.rateLimiter.hit(keys);
    fanoutIds(app, result.outbox);
    return { task: serializeKitchenTask(result.task), orderStatus: result.orderStatus, alreadyStarted: result.alreadyStarted };
  });

  app.post("/kitchen/tasks/:taskId/complete", async (request) => {
    const params = parse(z.object({ taskId: uuid }), request.params);
    const { auth, locationId } = await kitchenAuthForTask(app, request, params.taskId);
    const keys = kitchenMutateKeys(app, request, locationId);
    app.context.rateLimiter.assertAllowed(keys);
    const result = await app.context.withTenant(auth.organizationId, async (tx) => {
      const completed = await completeKitchenTask(tx, app.context.clock, auth, params.taskId);
      const outbox = completed.events.length
        ? await tx.outboxEvent.findMany({ where: { id: { in: completed.events } } })
        : [];
      return { ...completed, outbox };
    });
    app.context.rateLimiter.hit(keys);
    fanoutIds(app, result.outbox);
    return {
      task: serializeKitchenTask(result.task),
      orderStatus: result.orderStatus,
      alreadyCompleted: result.alreadyCompleted,
    };
  });

  app.post("/devices/me/ws-ticket", async (request) => {
    const device = await authenticateOptionalDevice(app, request);
    if (!device) throw Errors.authentication("Device HMAC headers required");
    const body = parse(z.object({ purpose: z.string() }), request.body);
    const purpose = parseWsTicketPurpose(body.purpose);
    const keys = [
      { key: `ws-ticket:ip:${hashedRatePart(clientIp(request))}`, policy: app.context.rateLimiter.limits.deviceWsTicketIp },
      { key: `ws-ticket:dev:${hashedRatePart(device.deviceId)}`, policy: app.context.rateLimiter.limits.deviceWsTicketDevice },
    ];
    app.context.rateLimiter.assertAllowed(keys);
    const issued = await app.context.withTenant(device.organizationId, (tx) =>
      issueDeviceWsTicket(tx, app.context.clock, device, purpose),
    );
    app.context.rateLimiter.hit(keys);
    return issued;
  });

  app.get("/locations/:locationId/token-display", async (request) => {
    const params = parse(z.object({ locationId: uuid }), request.params);
    const organizationId = await authorizeTokenDisplay(app, request, params.locationId);
    return app.context.withTenant(organizationId, (tx) =>
      getTokenDisplay(tx, app.context.clock, { organizationId, locationId: params.locationId }),
    );
  });

  app.get("/ws/kitchen", { websocket: true }, (socket, request) => {
    void handleKitchenSocket(app, socket, request);
  });
  app.get("/ws/token-display", { websocket: true }, (socket, request) => {
    void handleTokenDisplaySocket(app, socket, request);
  });
}

export async function authorizeKitchenSocket(
  app: FastifyInstance,
  request: FastifyRequest,
  locationId: string,
): Promise<{ organizationId: string; stationId: string | null }> {
  assertWsOrigin(app, request);
  rejectDeviceHmacQuery(request);
  const ticket = requestQuery(request).get("ticket");
  if (ticket) {
    const consumed = await consumeDeviceWsTicket(app.context.bootstrap, app.context.withTenant, app.context.clock, {
      ticket,
      purpose: "KITCHEN_WS",
      locationId,
    });
    return { organizationId: consumed.organizationId, stationId: consumed.stationId };
  }
  const user = await requireStaff(app, request);
  requireAnyPermission(user, "kitchen.read", "kitchen.work", "kitchen.manage");
  await app.context.withTenant(user.organizationId, async (tx) => {
    const location = await tx.location.findFirst({
      where: { id: locationId, organizationId: user.organizationId },
    });
    if (!location) throw Errors.notFound();
    requireLocationAccess(user, location);
  });
  return { organizationId: user.organizationId, stationId: null };
}

export async function authorizeTokenDisplay(
  app: FastifyInstance,
  request: FastifyRequest,
  locationId: string,
): Promise<string> {
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin.length > 0 && !isAllowedOrigin(origin, app.context.config.wsAllowedOrigins.concat(app.context.config.adminOrigins))) {
    throw Errors.authorization("Origin is not allowed");
  }
  rejectDeviceHmacQuery(request);
  if (requestPath(request) === "/ws/token-display") {
    const ticket = requestQuery(request).get("ticket");
    if (ticket) {
      const consumed = await consumeDeviceWsTicket(app.context.bootstrap, app.context.withTenant, app.context.clock, {
        ticket,
        purpose: "TOKEN_DISPLAY_WS",
        locationId,
      });
      return consumed.organizationId;
    }
  } else {
    const headers = deviceHeaders(request);
    if (headers) {
      const device = requireDeviceType(
        await authenticateDeviceRequest(app.context.bootstrap, app.context.withTenant, app.context.config, app.context.clock, {
          ...headers,
          method: request.method,
          path: requestPath(request),
          rawBody: request.rawBody ?? "",
        }),
        ["TOKEN_DISPLAY"],
      );
      if (device.locationId !== locationId) throw Errors.authorization("Device location mismatch");
      return device.organizationId;
    }
  }
  const user = await requireStaff(app, request);
  requireAnyPermission(user, "kitchen.read", "kitchen.manage");
  await app.context.withTenant(user.organizationId, async (tx) => {
    const location = await tx.location.findFirst({
      where: { id: locationId, organizationId: user.organizationId },
    });
    if (!location) throw Errors.notFound();
    requireLocationAccess(user, location);
  });
  return user.organizationId;
}

function assertWsOrigin(app: FastifyInstance, request: FastifyRequest) {
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin.length > 0 && !isAllowedOrigin(origin, app.context.config.wsAllowedOrigins)) {
    throw Errors.authorization("WebSocket origin is not allowed");
  }
}

async function handleKitchenSocket(
  app: FastifyInstance,
  socket: { send: (data: string) => void; close: () => void; on: (event: string, fn: () => void) => void },
  request: FastifyRequest,
) {
  const locationId = requestQuery(request).get("locationId");
  if (!locationId || !uuid.safeParse(locationId).success) {
    socket.close();
    return;
  }
  let auth: { organizationId: string; stationId: string | null };
  try {
    auth = await authorizeKitchenSocket(app, request, locationId);
  } catch {
    socket.close();
    return;
  }
  app.context.kitchenRealtime.subscribe(locationId, socket, auth.stationId);
  if (auth.stationId) {
    app.context.kitchenRealtime.subscribe(locationId, socket);
  }
  socket.on("close", () => {
    app.context.kitchenRealtime.unsubscribe(locationId, socket, auth.stationId);
    if (auth.stationId) app.context.kitchenRealtime.unsubscribe(locationId, socket);
  });
}

async function handleTokenDisplaySocket(
  app: FastifyInstance,
  socket: { send: (data: string) => void; close: () => void; on: (event: string, fn: () => void) => void },
  request: FastifyRequest,
) {
  const locationId = requestQuery(request).get("locationId");
  if (!locationId || !uuid.safeParse(locationId).success) {
    socket.close();
    return;
  }
  try {
    assertWsOrigin(app, request);
    await authorizeTokenDisplay(app, request, locationId);
  } catch {
    socket.close();
    return;
  }
  app.context.kitchenRealtime.subscribe(locationId, socket);
  socket.on("close", () => app.context.kitchenRealtime.unsubscribe(locationId, socket));
}

export type { AuthenticatedDevice, UserAuthContext };
