import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import argon2 from "argon2";
import type { FastifyInstance } from "fastify";
import { defaultLocationCapabilities, type SystemRole, type ScopeType } from "@tokensystem/shared";
import { buildApp } from "../src/app/build-app.js";
import { loadConfig } from "../src/lib/config.js";
import { systemClock, type Clock } from "../src/lib/clock.js";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/infrastructure/prisma.js";
import { assembleAppContext } from "../src/app/context.js";
import type { MemoryRateLimiter } from "../src/infrastructure/rate-limit.js";
import { newId } from "../src/lib/ids.js";
import { encryptAesGcm, randomBytesBuf } from "../src/lib/crypto.js";
import { hashBody, signDeviceRequest, buildCanonical } from "../src/modules/device/hmac.js";
import { COOKIE_NAME } from "../src/modules/identity/staff-auth.js";

let migrated = false;

export function ensureMigrated(): void {
  if (migrated) return;
  const result = spawnSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: resolve(process.cwd()),
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: migrateUrl() },
  });
  if (result.status !== 0) {
    throw new Error(`prisma migrate deploy failed: ${result.stdout}\n${result.stderr}`);
  }
  migrated = true;
}

export function migrateUrl(): string {
  return process.env.MIGRATE_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5433/tokensystem";
}

export function appUrl(): string {
  return process.env.DATABASE_URL ?? "postgresql://tokensystem_app:tokensystem@localhost:5433/tokensystem";
}

export function testConfig(overrides: Record<string, string | undefined> = {}) {
  return loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: appUrl(),
    MIGRATE_DATABASE_URL: migrateUrl(),
    SESSION_SECRET: process.env.SESSION_SECRET,
    DEVICE_KEY_ENCRYPTION_KEY: process.env.DEVICE_KEY_ENCRYPTION_KEY,
    DEVICE_KEY_VERSION: process.env.DEVICE_KEY_VERSION ?? "v1",
    LOG_LEVEL: "silent",
    ...overrides,
  });
}

export async function buildTestApp(
  clock: Clock = systemClock,
  rateLimiter?: MemoryRateLimiter,
  config = testConfig(),
  extras?: { razorpayClient?: import("../src/modules/payment/razorpay-client.js").RazorpayClient },
) {
  const prisma = createPrismaClient(config.DATABASE_URL);
  const bypass = createPrismaClient(migrateUrl());
  const logger = createLogger(config);
  const app = await buildApp(
    assembleAppContext({ config, prisma, clock, logger, rateLimiter, razorpayClient: extras?.razorpayClient }),
  );
  return { app, prisma, bypass, config, clock };
}

export async function closeTestApp(input: {
  app: FastifyInstance;
  prisma: ReturnType<typeof createPrismaClient>;
  bypass: ReturnType<typeof createPrismaClient>;
}) {
  await input?.app?.close();
  await input.prisma.$disconnect();
  await input.bypass.$disconnect();
}

export interface SeededOrg {
  organizationId: string;
  slug: string;
  restaurantId: string;
  siblingRestaurantId: string;
  locationId: string;
  siblingLocationId: string;
  ownerId: string;
  ownerEmail: string;
  password: string;
  qrKid: string;
  qrKeyHex: string;
}

export async function seedOrg(
  bypass: ReturnType<typeof createPrismaClient>,
  label: string,
): Promise<SeededOrg> {
  const suffix = `${label}-${newId().slice(0, 8)}`;
  const organizationId = newId();
  const restaurantId = newId();
  const siblingRestaurantId = newId();
  const locationId = newId();
  const siblingLocationId = newId();
  const ownerId = newId();
  const password = "CorrectHorse1";
  const ownerEmail = `owner@${suffix}.example`;
  const slug = suffix.toLowerCase();
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  const ownerRole = await bypass.role.findFirst({ where: { code: "OWNER", organizationId: null } });
  if (!ownerRole) throw new Error("system roles missing");

  await bypass.organization.create({
    data: { id: organizationId, name: label, slug, status: "ACTIVE" },
  });
  await bypass.restaurant.create({
    data: { id: restaurantId, organizationId, name: `${label} Tiffins`, slug: "tiffins" },
  });
  await bypass.restaurant.create({
    data: { id: siblingRestaurantId, organizationId, name: `${label} Biryani`, slug: "biryani" },
  });
  await bypass.location.create({
    data: {
      id: locationId,
      organizationId,
      restaurantId,
      name: "Madhapur",
      slug: "madhapur",
    },
  });
  await bypass.location.create({
    data: {
      id: siblingLocationId,
      organizationId,
      restaurantId: siblingRestaurantId,
      name: "Gachibowli",
      slug: "gachibowli",
    },
  });
  await bypass.locationSettings.create({
    data: { locationId, organizationId, capabilities: defaultLocationCapabilities() },
  });
  await bypass.locationSettings.create({
    data: { locationId: siblingLocationId, organizationId, capabilities: defaultLocationCapabilities() },
  });
  await bypass.kitchenStation.create({
    data: {
      id: newId(),
      organizationId,
      restaurantId,
      locationId,
      code: "MAIN",
      name: "Main",
      displayOrder: 0,
      isActive: true,
      isDefault: true,
      isRequiredForReady: true,
    },
  });
  await bypass.kitchenStation.create({
    data: {
      id: newId(),
      organizationId,
      restaurantId: siblingRestaurantId,
      locationId: siblingLocationId,
      code: "MAIN",
      name: "Main",
      displayOrder: 0,
      isActive: true,
      isDefault: true,
      isRequiredForReady: true,
    },
  });
  await bypass.user.create({
    data: {
      id: ownerId,
      organizationId,
      email: ownerEmail,
      passwordHash,
      name: "Owner",
      status: "ACTIVE",
    },
  });
  await bypass.userRole.create({
    data: {
      id: newId(),
      organizationId,
      userId: ownerId,
      roleId: ownerRole.id,
      scopeType: "ORGANIZATION",
      scopeId: organizationId,
    },
  });
  const qrPlain = randomBytesBuf(32);
  const kek = process.env.DEVICE_KEY_ENCRYPTION_KEY;
  if (!kek) throw new Error("DEVICE_KEY_ENCRYPTION_KEY required for test seed");
  await bypass.qrSigningKey.create({
    data: {
      id: newId(),
      organizationId,
      kid: "qr-v1",
      keyCiphertext: new Uint8Array(encryptAesGcm(qrPlain, kek)),
      keyVersion: process.env.DEVICE_KEY_VERSION ?? "v1",
      status: "ACTIVE",
    },
  });

  return {
    organizationId,
    slug,
    restaurantId,
    siblingRestaurantId,
    locationId,
    siblingLocationId,
    ownerId,
    ownerEmail,
    password,
    qrKid: "qr-v1",
    qrKeyHex: qrPlain.toString("hex"),
  };
}

export async function seedUser(
  bypass: ReturnType<typeof createPrismaClient>,
  org: SeededOrg,
  input: { role: SystemRole; scopeType: ScopeType; scopeId: string; email?: string; status?: string },
) {
  const id = newId();
  const password = "CorrectHorse1";
  const email = input.email ?? `${input.role.toLowerCase()}@${org.slug}.example`;
  const role = await bypass.role.findFirst({ where: { code: input.role, organizationId: null } });
  if (!role) throw new Error("role missing");
  await bypass.user.create({
    data: {
      id,
      organizationId: org.organizationId,
      email,
      passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
      name: input.role,
      status: input.status ?? "ACTIVE",
    },
  });
  await bypass.userRole.create({
    data: {
      id: newId(),
      organizationId: org.organizationId,
      userId: id,
      roleId: role.id,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
    },
  });
  return { id, email, password };
}

export async function login(
  app: FastifyInstance,
  slug: string,
  email: string,
  password: string,
) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/staff/login",
    payload: { organizationSlug: slug, email, password },
  });
  const cookie = res.cookies.find((c) => c.name === COOKIE_NAME)?.value;
  return { res, cookie };
}

export function cookieHeader(cookie: string) {
  return { cookie: `${COOKIE_NAME}=${cookie}` };
}

export function signPing(input: {
  deviceId: string;
  keyHex: string;
  ts: number;
  path?: string;
  rawBody?: string;
  method?: string;
}) {
  const path = input.path ?? "/devices/me/ping";
  const method = input.method ?? "POST";
  const rawBody = input.rawBody ?? "";
  const bodyHash = hashBody(rawBody);
  const canonical = buildCanonical({
    timestamp: String(input.ts),
    method,
    path,
    bodyHash,
  });
  const signature = signDeviceRequest(Buffer.from(input.keyHex, "hex"), canonical);
  return {
    headers: {
      "x-device-id": input.deviceId,
      "x-device-ts": String(input.ts),
      "x-device-sign": signature,
    },
    rawBody,
  };
}
