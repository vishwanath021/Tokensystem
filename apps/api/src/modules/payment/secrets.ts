import { Errors } from "../../lib/errors.js";

/** Resolves Phase 1 secret_ref pointers. Never accepts or returns a vault path as a usable secret. */
export function resolveSecretRef(secretRef: string): Buffer {
  if (secretRef.startsWith("env:")) {
    const name = secretRef.slice(4);
    const value = process.env[name];
    if (!value) {
      throw Errors.internal("Provider secret is not configured");
    }
    return Buffer.from(value, "utf8");
  }
  throw Errors.internal("Unsupported secret_ref scheme");
}
