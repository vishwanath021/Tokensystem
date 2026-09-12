export const KITCHEN_TASK_STATUSES = ["QUEUED", "IN_PROGRESS", "COMPLETED", "CANCELLED"] as const;
export type KitchenTaskStatus = (typeof KITCHEN_TASK_STATUSES)[number];

export const KITCHEN_ERROR_CODES = [
  "KITCHEN_DISABLED",
  "STATION_NOT_FOUND",
  "STATION_INACTIVE",
  "DEFAULT_STATION_REQUIRED",
  "KITCHEN_TASK_NOT_FOUND",
  "KITCHEN_TASK_ALREADY_STARTED",
  "KITCHEN_TASK_ALREADY_COMPLETED",
  "KITCHEN_TASK_INVALID_STATE",
  "KITCHEN_TASK_FORBIDDEN",
  "KITCHEN_ALREADY_PROVISIONED",
  "KITCHEN_PROVISIONING_FAILED",
  "ORDER_NOT_KITCHEN_ELIGIBLE",
  "ORDER_ALREADY_READY",
  "KITCHEN_ROUTE_INVALID",
] as const;
export type KitchenErrorCode = (typeof KITCHEN_ERROR_CODES)[number];

export const TOKEN_DISPLAY_READY_WINDOW_MS = 20 * 60 * 1000;

export const DEVICE_WS_TICKET_PURPOSES = ["KITCHEN_WS", "TOKEN_DISPLAY_WS"] as const;
export type DeviceWsTicketPurpose = (typeof DEVICE_WS_TICKET_PURPOSES)[number];

export const DEVICE_WS_TICKET_TTL_MS = 45_000;

export function effectiveVoiceEnabled(serverEnabled: boolean, localToggle: boolean): boolean {
  return serverEnabled && localToggle;
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const TEENS = [
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

export function tokenNumberToWords(value: number): string {
  const n = Math.trunc(value);
  if (n < 0 || n > 9999) return String(n);
  if (n < 10) return ONES[n]!;
  if (n < 20) return TEENS[n - 10]!;
  if (n < 100) {
    const remainder = n % 10;
    return remainder === 0 ? TENS[Math.floor(n / 10)]! : `${TENS[Math.floor(n / 10)]} ${ONES[remainder]}`;
  }
  if (n < 1000) {
    const remainder = n % 100;
    const head = `${ONES[Math.floor(n / 100)]} hundred`;
    return remainder === 0 ? head : `${head} ${tokenNumberToWords(remainder)}`;
  }
  const remainder = n % 1000;
  const head = `${tokenNumberToWords(Math.floor(n / 1000))} thousand`;
  return remainder === 0 ? head : `${head} ${tokenNumberToWords(remainder)}`;
}

export function tokenReadySpeech(tokenNumber: number): string {
  return `Token ${tokenNumberToWords(tokenNumber)} is ready.`;
}

export function selectNewReadyAnnouncements(input: {
  voiceEnabled: boolean;
  incomingReadyTokenNumbers: number[];
  previouslySeenReady: ReadonlySet<number>;
  announced: ReadonlySet<number>;
  hydrateOnly: boolean;
}): { announce: number[]; nextSeen: Set<number>; nextAnnounced: Set<number> } {
  const nextSeen = new Set(input.previouslySeenReady);
  const nextAnnounced = new Set(input.announced);
  const announce: number[] = [];
  for (const tokenNumber of input.incomingReadyTokenNumbers) {
    const unseen = !nextSeen.has(tokenNumber);
    nextSeen.add(tokenNumber);
    if (!input.voiceEnabled || input.hydrateOnly || !unseen || nextAnnounced.has(tokenNumber)) {
      continue;
    }
    announce.push(tokenNumber);
    nextAnnounced.add(tokenNumber);
  }
  return { announce, nextSeen, nextAnnounced };
}
