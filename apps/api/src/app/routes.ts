import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { pingDatabase } from "../infrastructure/tenant-tx.js";
import {
  clientIp,
  loginRateKeys,
  pairRateKeys,
  redeemRateKeys,
} from "../infrastructure/rate-limit.js";
import { hashToken } from "../lib/crypto.js";
import { CSRF_COOKIE, csrfTokenForSession } from "../lib/csrf.js";
import { Errors } from "../lib/errors.js";
import {
  COOKIE_NAME,
  assignRole,
  createStaffUser,
  loadStaffFromSession,
  loginStaff,
  logoutStaff,
} from "../modules/identity/staff-auth.js";
import { requireAnyPermission, requirePermission } from "../modules/identity/permissions.js";
import { listProviderCreateWatch } from "../modules/payment/payment-service.js";
import type { UserAuthContext } from "../modules/identity/can-access-location.js";
import {
  createLocation,
  createProviderAccount,
  createRestaurant,
  getLocationForActor,
  getResolvedCapabilities,
  listLocationsForActor,
  listProviderAccounts,
  listRestaurantsForActor,
  updateLocationSettings,
} from "../modules/tenant/tenant-service.js";
import {
  authenticateDeviceRequest,
  createPairingCode,
  redeemPairingCode,
  revokeDevice,
  rotateDeviceKey,
} from "../modules/device/device-service.js";

const cookieOpts = (secure: boolean, maxAge = 12 * 60 * 60) => ({
  httpOnly: true,
  secure,
  sameSite: "lax" as const,
  path: "/",
  maxAge,
});

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw Errors.validation("Invalid request", result.error.flatten());
  }
  return result.data;
}

async function requireStaff(app: FastifyInstance, request: FastifyRequest): Promise<UserAuthContext> {
  const token = request.cookies[COOKIE_NAME];
  if (!token) throw Errors.authentication();
  return loadStaffFromSession(app.context.bootstrap, app.context.withTenant, app.context.clock, token);
}

function requestPath(request: FastifyRequest): string {
  return request.url.split("?")[0] ?? request.url;
}

/** Registers health, staff auth, tenant admin, device pairing/HMAC ping, and mounts domain route modules. */
export async function registerRoutes(app: FastifyInstance) {
  const { prisma, config, clock, bootstrap, withTenant, rateLimiter } = app.context;

  app.get("/health/live", async () => ({ status: "ok" }));

  app.get("/health/ready", async (_request, reply) => {
    try {
      await pingDatabase(prisma);
      return { status: "ok" };
    } catch {
      return reply.status(503).send({ status: "not_ready" });
    }
  });

  app.post("/auth/staff/login", async (request, reply) => {
    const body = parse(
      z.object({
        organizationSlug: z.string().min(1),
        email: z.string().email(),
        password: z.string().min(1),
      }),
      request.body,
    );
    const { keys, resetKeys } = loginRateKeys(
      rateLimiter,
      clientIp(request),
      body.organizationSlug,
      body.email,
    );
    rateLimiter.assertAllowed(keys);
    try {
      const result = await loginStaff(bootstrap, withTenant, clock, body);
      rateLimiter.reset(resetKeys);
      const csrfToken = csrfTokenForSession(result.token, config.SESSION_SECRET);
      reply.setCookie(COOKIE_NAME, result.token, cookieOpts(config.cookieSecure));
      reply.setCookie(CSRF_COOKIE, csrfToken, {
        httpOnly: false,
        secure: config.cookieSecure,
        sameSite: "lax",
        path: "/",
        maxAge: 12 * 60 * 60,
      });
      return {
        userId: result.user.userId,
        organizationId: result.user.organizationId,
        assignments: result.user.assignments,
        csrfToken,
      };
    } catch (error) {
      rateLimiter.hit(keys);
      throw error;
    }
  });

  app.post("/auth/staff/logout", async (request, reply) => {
    const token = request.cookies[COOKIE_NAME];
    if (token) await logoutStaff(bootstrap, withTenant, token);
    reply.clearCookie(COOKIE_NAME, { path: "/" });
    reply.clearCookie(CSRF_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/auth/staff/me", async (request) => {
    const user = await requireStaff(app, request);
    const token = request.cookies[COOKIE_NAME];
    return {
      ...user,
      csrfToken: token ? csrfTokenForSession(token, config.SESSION_SECRET) : undefined,
    };
  });

  app.get("/restaurants", async (request) => {
    const user = await requireStaff(app, request);
    return withTenant(user.organizationId, (tx) => listRestaurantsForActor(tx, user));
  });

  app.post("/restaurants", async (request) => {
    const user = await requireStaff(app, request);
    const body = parse(z.object({ name: z.string().min(1), slug: z.string().min(1) }), request.body);
    return withTenant(user.organizationId, (tx) => createRestaurant(tx, user, body));
  });

  app.get("/locations", async (request) => {
    const user = await requireStaff(app, request);
    return withTenant(user.organizationId, (tx) => listLocationsForActor(tx, user));
  });

  app.post("/locations", async (request) => {
    const user = await requireStaff(app, request);
    const body = parse(
      z.object({
        restaurantId: z.string().uuid(),
        name: z.string().min(1),
        slug: z.string().min(1),
        timezone: z.string().optional(),
      }),
      request.body,
    );
    return withTenant(user.organizationId, (tx) => createLocation(tx, user, body));
  });

  app.get("/locations/:locationId", async (request) => {
    const user = await requireStaff(app, request);
    const params = parse(z.object({ locationId: z.string().uuid() }), request.params);
    return withTenant(user.organizationId, (tx) => getLocationForActor(tx, user, params.locationId));
  });

  app.get("/locations/:locationId/settings", async (request) => {
    const user = await requireStaff(app, request);
    const params = parse(z.object({ locationId: z.string().uuid() }), request.params);
    return withTenant(user.organizationId, (tx) => getResolvedCapabilities(tx, user, params.locationId));
  });

  app.patch("/locations/:locationId/settings", async (request) => {
    const user = await requireStaff(app, request);
    const params = parse(z.object({ locationId: z.string().uuid() }), request.params);
    const body = parse(
      z.object({
        capabilities: z.record(z.unknown()).optional(),
        providerAccountId: z.string().uuid().nullable().optional(),
      }),
      request.body,
    );
    return withTenant(user.organizationId, (tx) =>
      updateLocationSettings(tx, user, params.locationId, { ...body, requestId: request.requestId }),
    );
  });

  app.post("/provider-accounts", async (request) => {
    const user = await requireStaff(app, request);
    const body = parse(
      z.object({
        provider: z.enum(["MOCK", "MOCK_UPI", "RAZORPAY", "CASHFREE"]),
        externalMerchantId: z.string().min(1),
        secretRef: z.string().min(3),
        locationId: z.string().uuid().optional(),
        environment: z.enum(["TEST", "LIVE"]).optional(),
        publicCredentialRef: z.string().min(3).optional(),
        webhookSecretRef: z.string().min(3).optional(),
      }),
      request.body,
    );
    const created = await withTenant(user.organizationId, (tx) =>
      createProviderAccount(tx, user, { ...body, requestId: request.requestId }),
    );
    return {
      id: created.id,
      publicId: created.publicId,
      organizationId: created.organizationId,
      locationId: created.locationId,
      provider: created.provider,
      environment: created.environment,
      externalMerchantId: created.externalMerchantId,
      status: created.status,
      secretConfigured: true,
      publicCredentialConfigured: Boolean(created.publicCredentialRef),
      webhookSecretConfigured: Boolean(created.webhookSecretRef),
    };
  });

  app.get("/locations/:locationId/payments/provider-create-watch", async (request) => {
    const user = await requireStaff(app, request);
    requireAnyPermission(user, "provider_account.write", "payment.cash_confirm");
    const params = parse(z.object({ locationId: z.string().uuid() }), request.params);
    return withTenant(user.organizationId, async (tx) => {
      await getLocationForActor(tx, user, params.locationId);
      return listProviderCreateWatch(tx, user.organizationId, params.locationId);
    });
  });

  app.get("/provider-accounts", async (request) => {
    const user = await requireStaff(app, request);
    const rows = await withTenant(user.organizationId, (tx) => listProviderAccounts(tx, user));
    return rows.map((row) => ({
      id: row.id,
      publicId: row.publicId,
      organizationId: row.organizationId,
      locationId: row.locationId,
      provider: row.provider,
      environment: row.environment,
      externalMerchantId: row.externalMerchantId,
      status: row.status,
      secretConfigured: Boolean(row.secretRef),
      publicCredentialConfigured: Boolean(row.publicCredentialRef),
      webhookSecretConfigured: Boolean(row.webhookSecretRef),
      webhookPath:
        row.provider === "RAZORPAY"
          ? `/webhooks/payments/razorpay/${row.publicId}`
          : `/webhooks/payments/${row.publicId}`,
    }));
  });

  app.get("/provider-accounts/by-public-id/:publicId", async (request) => {
    const user = await requireStaff(app, request);
    requirePermission(user, "provider_account.write");
    const params = parse(z.object({ publicId: z.string().min(1) }), request.params);
    const account = await bootstrap.lookupProviderAccountByPublicId(params.publicId);
    if (!account || account.organization_id !== user.organizationId) {
      throw Errors.notFound();
    }
    return {
      id: account.id,
      publicId: account.public_id,
      organizationId: account.organization_id,
      locationId: account.location_id,
      provider: account.provider,
      status: account.status,
    };
  });

  app.post("/users", async (request) => {
    const user = await requireStaff(app, request);
    requirePermission(user, "user.write");
    const body = parse(
      z.object({
        email: z.string().email(),
        password: z.string().min(8),
        name: z.string().min(1),
      }),
      request.body,
    );
    return withTenant(user.organizationId, (tx) =>
      createStaffUser(tx, user, { ...body, requestId: request.requestId }),
    );
  });

  app.post("/users/:userId/roles", async (request) => {
    const user = await requireStaff(app, request);
    requirePermission(user, "user.role.assign");
    const params = parse(z.object({ userId: z.string().uuid() }), request.params);
    const body = parse(
      z.object({
        role: z.enum(["OWNER", "MANAGER", "CASHIER", "KITCHEN", "VIEWER"]),
        scopeType: z.enum(["ORGANIZATION", "RESTAURANT", "LOCATION"]),
        scopeId: z.string().uuid(),
      }),
      request.body,
    );
    await withTenant(user.organizationId, (tx) =>
      assignRole(tx, user, { ...body, userId: params.userId, requestId: request.requestId }),
    );
    return { ok: true };
  });

  app.post("/devices/pairing-codes", async (request) => {
    const user = await requireStaff(app, request);
    const pairKeys = pairRateKeys(rateLimiter, user.organizationId, user.userId);
    rateLimiter.assertAllowed(pairKeys);
    const body = parse(
      z.object({
        locationId: z.string().uuid(),
        type: z.enum(["KIOSK", "KITCHEN_DISPLAY", "TOKEN_DISPLAY", "CASHIER", "PRINTER_AGENT", "ADMIN"]),
        name: z.string().min(1),
      }),
      request.body,
    );
    const created = await withTenant(user.organizationId, (tx) =>
      createPairingCode(tx, user, clock, { ...body, requestId: request.requestId }),
    );
    rateLimiter.hit(pairKeys);
    return created;
  });

  app.post("/devices/redeem", async (request) => {
    const body = parse(z.object({ pairingCode: z.string().min(8) }), request.body);
    const { keys, resetKeys } = redeemRateKeys(rateLimiter, clientIp(request), hashToken(body.pairingCode));
    rateLimiter.assertAllowed(keys);
    try {
      const result = await redeemPairingCode(
        bootstrap,
        withTenant,
        config,
        clock,
        body.pairingCode,
        request.requestId,
      );
      rateLimiter.reset(resetKeys);
      return result;
    } catch (error) {
      rateLimiter.hit(keys);
      throw error;
    }
  });

  app.post("/devices/:deviceId/revoke", async (request) => {
    const user = await requireStaff(app, request);
    const params = parse(z.object({ deviceId: z.string().uuid() }), request.params);
    await withTenant(user.organizationId, (tx) =>
      revokeDevice(tx, user, params.deviceId, request.requestId),
    );
    return { ok: true };
  });

  app.post("/devices/:deviceId/rotate", async (request) => {
    const user = await requireStaff(app, request);
    const params = parse(z.object({ deviceId: z.string().uuid() }), request.params);
    return withTenant(user.organizationId, (tx) =>
      rotateDeviceKey(tx, user, config, params.deviceId, request.requestId),
    );
  });

  app.post("/devices/me/ping", async (request) => {
    const deviceId = request.headers["x-device-id"];
    const timestamp = request.headers["x-device-ts"];
    const signature = request.headers["x-device-sign"];
    if (typeof deviceId !== "string" || typeof timestamp !== "string" || typeof signature !== "string") {
      throw Errors.authentication("Missing device headers");
    }
    const device = await authenticateDeviceRequest(bootstrap, withTenant, config, clock, {
      deviceId,
      timestamp,
      signature,
      method: request.method,
      path: requestPath(request),
      rawBody: request.rawBody ?? "",
    });
    return { ok: true, deviceId: device.deviceId, locationId: device.locationId };
  });
}
