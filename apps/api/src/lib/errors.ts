export type ErrorCode =
  | "VALIDATION"
  | "AUTHENTICATION"
  | "AUTHORIZATION"
  | "NOT_FOUND"
  | "CONFLICT"
  | "TENANT_VIOLATION"
  | "RATE_LIMIT"
  | "INTERNAL"
  | "CART_VERSION_CONFLICT"
  | "CART_EMPTY"
  | "ITEM_UNAVAILABLE"
  | "VARIANT_UNAVAILABLE"
  | "INVALID_MODIFIER_SELECTION"
  | "SERVICE_MODE_DISABLED"
  | "REPRICE_REQUIRED"
  | "ORDER_ALREADY_PLACED"
  | "ORDER_EXPIRED"
  | "IDEMPOTENCY_CONFLICT"
  | "ORDER_ACCESS_DENIED"
  | "IDEMPOTENCY_KEY_REQUIRED"
  | "PAYMENT_METHOD_DISABLED"
  | "PAYMENT_ALREADY_SUCCEEDED"
  | "PAYMENT_ATTEMPT_ACTIVE"
  | "PAYMENT_NOT_PAYABLE"
  | "PAYMENT_AMOUNT_MISMATCH"
  | "PAYMENT_PROVIDER_ERROR"
  | "PAYMENT_PROVIDER_UNAVAILABLE"
  | "PAYMENT_PROVIDER_TIMEOUT"
  | "PAYMENT_PROVIDER_CONFIGURATION_INVALID"
  | "PAYMENT_PROVIDER_RESPONSE_INVALID"
  | "PAYMENT_PROVIDER_SIGNATURE_INVALID"
  | "PAYMENT_PROVIDER_IDENTITY_AMBIGUOUS"
  | "PAYMENT_EXPIRED"
  | "WEBHOOK_INVALID"
  | "CASH_CONFIRM_FORBIDDEN"
  | "DOUBLE_CAPTURE_DETECTED"
  | "ORDER_PAYMENT_EXPIRED"
  | "KITCHEN_DISABLED"
  | "STATION_NOT_FOUND"
  | "STATION_INACTIVE"
  | "DEFAULT_STATION_REQUIRED"
  | "KITCHEN_TASK_NOT_FOUND"
  | "KITCHEN_TASK_ALREADY_STARTED"
  | "KITCHEN_TASK_ALREADY_COMPLETED"
  | "KITCHEN_TASK_INVALID_STATE"
  | "KITCHEN_TASK_FORBIDDEN"
  | "KITCHEN_ALREADY_PROVISIONED"
  | "KITCHEN_PROVISIONING_FAILED"
  | "ORDER_NOT_KITCHEN_ELIGIBLE"
  | "ORDER_ALREADY_READY"
  | "KITCHEN_ROUTE_INVALID"
  | "PRINTER_NOT_FOUND"
  | "PRINTER_INACTIVE"
  | "PRINTER_ROUTE_INVALID"
  | "PRINT_JOB_NOT_FOUND"
  | "PRINT_CLAIM_FORBIDDEN"
  | "PRINT_ACK_FORBIDDEN"
  | "PRINT_REPRINT_FORBIDDEN"
  | "PRINTER_CONNECTION_TYPE_UNSUPPORTED"
  | "UNSUPPORTED_DOCUMENT_VERSION"
  | "INVALID_PRINTER_CONFIG"
  | "CONTACT_NOT_ALLOWED"
  | "INVALID_PHONE";

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly httpStatus: number,
    public readonly details?: unknown,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const Errors = {
  validation: (message: string, details?: unknown) => new AppError("VALIDATION", message, 400, details),
  authentication: (message = "Authentication required") => new AppError("AUTHENTICATION", message, 401),
  authorization: (message = "Forbidden") => new AppError("AUTHORIZATION", message, 403),
  notFound: (message = "Not found") => new AppError("NOT_FOUND", message, 404),
  conflict: (message: string) => new AppError("CONFLICT", message, 409),
  tenant: (message = "Not found") => new AppError("TENANT_VIOLATION", message, 404),
  rateLimit: (retryAfterSeconds = 60) =>
    new AppError("RATE_LIMIT", "Too many requests", 429, undefined, retryAfterSeconds),
  internal: (message = "Internal server error") => new AppError("INTERNAL", message, 500),
};

export function httpStatusFor(error: unknown): number {
  if (error instanceof AppError) return error.httpStatus;
  return 500;
}
