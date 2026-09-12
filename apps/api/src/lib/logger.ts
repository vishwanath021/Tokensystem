import pino from "pino";
import type { AppConfig } from "./config.js";

const DENY = new Set([
  "password",
  "passwordHash",
  "password_hash",
  "deviceSigningKey",
  "device_signing_key",
  "sessionToken",
  "authorization",
  "cookie",
  "x-device-sign",
  "ticket",
  "x-order-access",
  "orderAccessToken",
  "order_access_token",
  "secret",
  "secretRef",
  "x-mock-signature",
  "x-razorpay-signature",
  "webhookSignature",
  "credential_key_ciphertext",
]);

function redactValue(_key: string, value: unknown): unknown {
  if (typeof value === "string") return "[redacted]";
  return "[redacted]";
}

export function createLogger(config: AppConfig) {
  return pino({
    level: config.LOG_LEVEL,
    redact: {
      paths: [
        ...DENY,
        "*.password",
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers.x-device-sign",
        "req.headers.x-order-access",
      ],
      censor: "[redacted]",
    },
    serializers: {
      err: pino.stdSerializers.err,
      req(req) {
        const serialized = pino.stdSerializers.req(req);
        if (typeof serialized.url === "string") {
          serialized.url = serialized.url
            .replace(/([?&](?:ticket|x-device-sign|x-device-id|x-device-ts)=)[^&]*/gi, "$1[redacted]");
        }
        return serialized;
      },
    },
    hooks: {
      logMethod(args, method) {
        if (args[0] && typeof args[0] === "object") {
          for (const key of Object.keys(args[0] as Record<string, unknown>)) {
            if (DENY.has(key.toLowerCase()) || DENY.has(key)) {
              (args[0] as Record<string, unknown>)[key] = redactValue(key, (args[0] as Record<string, unknown>)[key]);
            }
          }
        }
        method.apply(this, args);
      },
    },
  });
}

export type AppLogger = ReturnType<typeof createLogger>;
