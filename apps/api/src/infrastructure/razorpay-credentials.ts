import type { PrismaClient } from "@prisma/client";
import { resolveSecretRef } from "../modules/payment/secrets.js";
import {
  assertRazorpayEnvironmentMatch,
  type RazorpayCredentialPort,
  type RazorpayCredentials,
} from "../modules/payment/razorpay-credentials.js";
import { RazorpayProviderError } from "../modules/payment/razorpay-client.js";

/**
 * Loads Razorpay env refs for a tenant-owned account. Called by the adapter after payment flow established org+account.
 * Uses organization-bound SECURITY DEFINER lookup; never accepts a bare UUID from HTTP.
 */
export function createRazorpayCredentialLoader(prisma: PrismaClient): RazorpayCredentialPort {
  return {
    async load(input: { providerAccountId: string; organizationId: string }): Promise<RazorpayCredentials> {
      if (!input.organizationId || !input.providerAccountId) {
        throw new RazorpayProviderError("Razorpay lookup requires organization and account", "configuration");
      }
      const rows = await prisma.$queryRaw<
        Array<{
          id: string;
          organization_id: string;
          provider: string;
          status: string;
          environment: string | null;
          secret_ref: string;
          public_credential_ref: string | null;
          webhook_secret_ref: string | null;
        }>
      >`SELECT * FROM app.lookup_provider_account_by_id(${input.organizationId}::uuid, ${input.providerAccountId}::uuid)`;
      const account = rows[0];
      if (!account || account.provider !== "RAZORPAY" || account.status !== "ACTIVE") {
        throw new RazorpayProviderError("Razorpay account is not active", "configuration");
      }
      const environment = account.environment === "LIVE" ? "LIVE" : "TEST";
      if (!account.public_credential_ref || !account.webhook_secret_ref) {
        throw new RazorpayProviderError("Razorpay credential refs are missing", "configuration");
      }
      let keyId: string;
      let keySecret: string;
      let webhookSecret: string;
      try {
        keyId = resolveSecretRef(account.public_credential_ref).toString("utf8");
        keySecret = resolveSecretRef(account.secret_ref).toString("utf8");
        webhookSecret = resolveSecretRef(account.webhook_secret_ref).toString("utf8");
      } catch {
        throw new RazorpayProviderError("Razorpay secret is not configured", "configuration");
      }
      try {
        assertRazorpayEnvironmentMatch(environment, keyId);
      } catch (error) {
        throw new RazorpayProviderError(error instanceof Error ? error.message : "env mismatch", "configuration");
      }
      return {
        providerAccountId: account.id,
        organizationId: account.organization_id,
        environment,
        keyId,
        keySecret,
        webhookSecret,
      };
    },
  };
}
