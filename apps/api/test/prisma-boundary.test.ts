import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBootstrapLookups } from "../src/infrastructure/bootstrap.js";
import { createTenantRunner } from "../src/infrastructure/tenant-tx.js";
import { createLocation } from "../src/modules/tenant/tenant-service.js";
import { buildTestApp, closeTestApp, ensureMigrated, seedOrg, seedUser } from "./helpers.js";

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Prisma / TenantDb boundary", () => {
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let orgA: Awaited<ReturnType<typeof seedOrg>>;
  let orgB: Awaited<ReturnType<typeof seedOrg>>;

  beforeAll(async () => {
    ensureMigrated();
    harness = await buildTestApp();
    orgA = await seedOrg(harness.bypass, "BoundA");
    orgB = await seedOrg(harness.bypass, "BoundB");
  });

  afterAll(async () => {
    await closeTestApp(harness);
  });

  it("tenant modules do not import PrismaClient or createPrismaClient", () => {
    const root = join(process.cwd(), "src/modules");
    const offenders: string[] = [];
    for (const file of walkTsFiles(root)) {
      const text = readFileSync(file, "utf8");
      if (text.includes("PrismaClient") || text.includes("createPrismaClient") || text.includes('from "@prisma/client"')) {
        offenders.push(file.replace(process.cwd(), "."));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("bootstrap lookups are a closed named set, not a generic query client", () => {
    const bootstrap = createBootstrapLookups(harness.prisma);
    expect(Object.keys(bootstrap).sort()).toEqual([
      "lookupCatalogSessionByTokenHash",
      "lookupDeviceTenantById",
      "lookupDeviceWsTicketByHash",
      "lookupLocationTenantById",
      "lookupOrderAccessByTokenHash",
      "lookupOrganizationBySlug",
      "lookupPairingCodeByHash",
      "lookupProviderAccountByPublicId",
      "lookupStaffSessionByTokenHash",
    ]);
    expect(bootstrap).not.toHaveProperty("$queryRaw");
    expect(bootstrap).not.toHaveProperty("user");
    expect(bootstrap).not.toHaveProperty("organization");
  });

  it("createLocation runs only through TenantDb / withTenantTransaction", async () => {
    const owner = {
      userId: orgA.ownerId,
      organizationId: orgA.organizationId,
      assignments: [{ role: "OWNER" as const, scopeType: "ORGANIZATION" as const, scopeId: orgA.organizationId }],
    };
    const withTenant = createTenantRunner(harness.prisma);
    const created = await withTenant(orgA.organizationId, (tx) =>
      createLocation(tx, owner, {
        restaurantId: orgA.restaurantId,
        name: "Kukatpally",
        slug: `kphb-${Date.now()}`,
      }),
    );
    expect(created.organizationId).toBe(orgA.organizationId);
    expect(created.restaurantId).toBe(orgA.restaurantId);
  });

  it("RLS still rejects cross-org access on the app role", async () => {
    const rows = await harness.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.organization_id', ${orgA.organizationId}, true)`;
      return tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM locations WHERE id = ${orgB.locationId}::uuid`;
    });
    expect(rows).toHaveLength(0);
  });

  it("location-scoped staff cannot create a location via the parent-scope rule", async () => {
    const cashier = await seedUser(harness.bypass, orgA, {
      role: "CASHIER",
      scopeType: "LOCATION",
      scopeId: orgA.locationId,
    });
    const withTenant = createTenantRunner(harness.prisma);
    const actor = {
      userId: cashier.id,
      organizationId: orgA.organizationId,
      assignments: [{ role: "CASHIER" as const, scopeType: "LOCATION" as const, scopeId: orgA.locationId }],
    };
    await expect(
      withTenant(orgA.organizationId, (tx) =>
        createLocation(tx, actor, {
          restaurantId: orgA.restaurantId,
          name: "Nope",
          slug: "nope-loc",
        }),
      ),
    ).rejects.toMatchObject({ httpStatus: 403 });
  });
});
