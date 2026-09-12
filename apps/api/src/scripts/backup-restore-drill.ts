import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../lib/config.js";
import { createPrismaClient } from "../infrastructure/prisma.js";
import { runIntegrityChecks } from "../infrastructure/integrity.js";
import { isKnownTestHost } from "../lib/production-config.js";

export interface RestoreDrillReport {
  backupCreated: boolean;
  restoreDbCreated: boolean;
  restoreCompleted: boolean;
  schemaVerified: boolean;
  migrationStateVerified: boolean;
  recordCountsVerified: boolean;
  integrityVerified: boolean;
  rlsVerified: boolean;
  temporaryDbRemoved: boolean;
  dumpBytes: number;
  restoreDatabase: string;
  baseline: Record<string, number>;
  restored: Record<string, number>;
}

function replaceDbName(url: string, dbName: string): string {
  return url.replace(/\/([^/?]+)(\?|$)/, `/${dbName}$2`);
}

function maintenanceUrl(url: string): string {
  return replaceDbName(url, "postgres");
}

export function hasPostgresClientTools(): boolean {
  return ["pg_dump", "pg_restore", "psql"].every((name) => {
    try {
      execFileSync("which", [name], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
}

export function backupRestoreDrillRequired(): boolean {
  return process.env.CI === "true" || process.env.REQUIRE_BACKUP_RESTORE_DRILL === "true";
}

async function counts(prisma: ReturnType<typeof createPrismaClient>) {
  const [organizations, orders, orderItems, succeededPayments, tokens, kitchenTasks, printJobs, notificationJobs, providerAccounts, outboxEvents] =
    await Promise.all([
      prisma.organization.count(),
      prisma.order.count(),
      prisma.orderItem.count(),
      prisma.payment.count({ where: { status: "SUCCEEDED" } }),
      prisma.token.count(),
      prisma.kitchenTask.count(),
      prisma.printJob.count(),
      prisma.notificationJob.count(),
      prisma.providerAccount.count(),
      prisma.outboxEvent.count(),
    ]);
  return {
    organizations,
    orders,
    orderItems,
    succeededPayments,
    tokens,
    kitchenTasks,
    printJobs,
    notificationJobs,
    providerAccounts,
    outboxEvents,
  };
}

/**
 * Local restore drill: dump current DB, restore into a generated temp database, verify, drop temp DB.
 * Never targets the source name. Refuses production-looking hosts.
 */
export async function runBackupRestoreDrill(): Promise<RestoreDrillReport> {
  if (!hasPostgresClientTools()) {
    if (backupRestoreDrillRequired()) {
      throw new Error("pg_dump/pg_restore/psql are required in CI. Install PostgreSQL client tools.");
    }
    throw new Error("PostgreSQL client tools are not installed. Local environments may skip the Vitest wrapper.");
  }
  const config = loadConfig();
  const adminUrl = config.MIGRATE_DATABASE_URL ?? config.DATABASE_URL;
  if (!isKnownTestHost(adminUrl)) {
    throw new Error("Restore drill refused for non-local database");
  }
  const sourceName = new URL(adminUrl).pathname.replace(/^\//, "").split("?")[0] ?? "";
  const dir = mkdtempSync(join(tmpdir(), "ts-restore-"));
  const dump = join(dir, "drill.dump");
  const source = createPrismaClient(adminUrl);
  let baseline: Record<string, number>;
  try {
    baseline = await counts(source);
  } finally {
    await source.$disconnect();
  }
  if (baseline.organizations === 0 || baseline.succeededPayments === 0) {
    throw new Error(
      "Restore drill requires representative data (organization + successful payment). Run the API test suite or seed first.",
    );
  }
  execFileSync("pg_dump", ["--format=custom", "--no-owner", "--no-acl", `--dbname=${adminUrl}`, `--file=${dump}`]);
  const dbName = `tokensystem_restore_${Date.now()}_${process.pid}`;
  if (dbName === sourceName) {
    throw new Error("Refusing to restore over the source database");
  }
  const restoreUrl = replaceDbName(adminUrl, dbName);
  const admin = maintenanceUrl(adminUrl);
  execFileSync("psql", [admin, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE ${dbName}`]);
  let temporaryDbRemoved = false;
  try {
    execFileSync("pg_restore", ["--no-owner", "--no-acl", `--dbname=${restoreUrl}`, dump]);
    const prisma = createPrismaClient(restoreUrl);
    try {
      const restored = await counts(prisma);
      const rls = await prisma.$queryRaw<
        Array<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>
      >`
        SELECT relname, relrowsecurity, relforcerowsecurity
        FROM pg_class
        WHERE relname IN ('orders', 'payments', 'tokens')
      `;
      const migrations = await prisma.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*)::bigint AS count FROM _prisma_migrations
      `;
      const integrity = await runIntegrityChecks(prisma);
      const schemaVerified = restored.organizations > 0;
      const recordCountsVerified =
        restored.organizations === baseline.organizations &&
        restored.orders === baseline.orders &&
        restored.succeededPayments === baseline.succeededPayments &&
        restored.tokens === baseline.tokens &&
        restored.kitchenTasks === baseline.kitchenTasks;
      const rlsVerified = rls.length > 0 && rls.every((row) => row.relrowsecurity && row.relforcerowsecurity);
      const migrationStateVerified = Number(migrations[0]?.count ?? 0) > 0;
      const report: RestoreDrillReport = {
        backupCreated: statSync(dump).size > 0,
        restoreDbCreated: true,
        restoreCompleted: true,
        schemaVerified,
        migrationStateVerified,
        recordCountsVerified,
        integrityVerified: integrity.ok,
        rlsVerified,
        temporaryDbRemoved,
        dumpBytes: statSync(dump).size,
        restoreDatabase: dbName,
        baseline,
        restored,
      };
      if (!report.backupCreated || !schemaVerified || !recordCountsVerified || !integrity.ok || !rlsVerified) {
        throw new Error(
          `Restore drill verification failed ${JSON.stringify({
            backupCreated: report.backupCreated,
            schemaVerified,
            recordCountsVerified,
            integrityVerified: integrity.ok,
            rlsVerified,
            baseline,
            restored,
            findings: integrity.findings.filter((finding) => finding.count > 0),
          })}`,
        );
      }
      return report;
    } finally {
      await prisma.$disconnect();
    }
  } finally {
    try {
      execFileSync("psql", [admin, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`]);
      temporaryDbRemoved = true;
    } catch {
      execFileSync("psql", [admin, "-c", `DROP DATABASE IF EXISTS ${dbName}`]);
      temporaryDbRemoved = true;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function printReport(report: RestoreDrillReport) {
  console.log(
    [
      `backup created: ${report.backupCreated} (${report.dumpBytes} bytes)`,
      `restore DB created: ${report.restoreDatabase}`,
      `restore completed: ${report.restoreCompleted}`,
      `schema verified: ${report.schemaVerified}`,
      `migration state verified: ${report.migrationStateVerified}`,
      `record counts verified: ${report.recordCountsVerified}`,
      `integrity verified: ${report.integrityVerified}`,
      `RLS verified: ${report.rlsVerified}`,
      `temporary DB removed: ${report.temporaryDbRemoved}`,
    ].join("\n"),
  );
}

const invoked = process.argv[1]?.includes("backup-restore-drill");
if (invoked) {
  runBackupRestoreDrill()
    .then((result) => {
      result.temporaryDbRemoved = true;
      printReport(result);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
