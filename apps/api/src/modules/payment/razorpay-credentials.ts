export interface RazorpayCredentials {
  providerAccountId: string;
  organizationId: string;
  environment: "TEST" | "LIVE";
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}

export interface RazorpayCredentialPort {
  load(input: { providerAccountId: string; organizationId: string }): Promise<RazorpayCredentials>;
}

/** Rejects TEST/LIVE credential mix-ups. Called when loading Razorpay keys before any network call. */
export function assertRazorpayEnvironmentMatch(environment: "TEST" | "LIVE", keyId: string) {
  const testKey = keyId.startsWith("rzp_test_");
  const liveKey = keyId.startsWith("rzp_live_");
  if (environment === "LIVE" && testKey) {
    throw new Error("TEST Razorpay key cannot be used with a LIVE provider account");
  }
  if (environment === "TEST" && liveKey) {
    throw new Error("LIVE Razorpay key cannot be used with a TEST provider account");
  }
  if (!testKey && !liveKey) {
    throw new Error("Razorpay key id must start with rzp_test_ or rzp_live_");
  }
}
