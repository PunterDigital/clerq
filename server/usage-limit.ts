// How often a person or a business may start something that costs money or a lot
// of work: reading a receipt with AI, a bulk download. In memory with fixed
// windows, like the REST API's limit (server/api/v1.ts): Clerq runs as one
// process per deployment.

export type UsageLimit = {
  // Names both what is limited and for whom, e.g. "scan:user:<id>".
  key: string;
  max: number;
  windowMs: number;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const windows = new Map<string, { count: number; endsAt: number }>();

// The seconds to wait until every limit has room again, 0 when they all do.
// Counts nothing.
export function secondsToWait(limits: readonly UsageLimit[], now = Date.now()): number {
  let waitMs = 0;
  for (const { key, max } of limits) {
    const window = windows.get(key);
    if (window && window.endsAt > now && window.count >= max) {
      waitMs = Math.max(waitMs, window.endsAt - now);
    }
  }
  return Math.ceil(waitMs / 1000);
}

// Counts one use against every limit, or against none when one of them is used
// up. Returns 0 when it may go ahead, or else the seconds to wait.
export function takeUse(limits: readonly UsageLimit[], now = Date.now()): number {
  if (windows.size > 10_000) {
    for (const [key, window] of windows) {
      if (window.endsAt <= now) windows.delete(key);
    }
  }
  const wait = secondsToWait(limits, now);
  if (wait > 0) return wait;

  for (const { key, windowMs } of limits) {
    const window = windows.get(key);
    if (window && window.endsAt > now) window.count += 1;
    else windows.set(key, { count: 1, endsAt: now + windowMs });
  }
  return 0;
}

export function resetUsage(): void {
  windows.clear();
}

export const SCANS_PER_USER = 30;
export const SCANS_PER_BUSINESS = 200;

export function scanLimits(userId: string, businessId: string): UsageLimit[] {
  return [
    { key: `scan:user:${userId}`, max: SCANS_PER_USER, windowMs: 10 * MINUTE },
    { key: `scan:business:${businessId}`, max: SCANS_PER_BUSINESS, windowMs: DAY },
  ];
}

// Far above what a person types in; the site, the API and connected AI apps
// count together (#8354).
export const EXPENSES_PER_HOUR = 300;

export function newExpenseLimits(userId: string): UsageLimit[] {
  return [{ key: `expense:user:${userId}`, max: EXPENSES_PER_HOUR, windowMs: HOUR }];
}

// Bulk downloads read everything a business has stored (#7282). A year of
// receipts, month by month, fits in one window, and so do a few years of
// invoices in all three formats (#7928).
const DOWNLOADS = { receipts: 20, export: 5, invoices: 10 } as const;
export type DownloadKind = keyof typeof DOWNLOADS;

export function downloadLimits(kind: DownloadKind, userId: string): UsageLimit[] {
  return [
    { key: `download:${kind}:user:${userId}`, max: DOWNLOADS[kind], windowMs: 10 * MINUTE },
  ];
}

// The daily reports of other installs (#8161). Several installs can share one
// address. The limit for all senders together bounds what is kept in memory.
export function telemetryLimits(ip: string | null): UsageLimit[] {
  return [
    { key: `telemetry:ip:${ip ?? "unknown"}`, max: 20, windowMs: HOUR },
    { key: "telemetry:all", max: 5_000, windowMs: HOUR },
  ];
}

// Everything a browser asks for, per person (#7213). Far above what the pages
// need; a script has the API, with its own limit per key. Pages themselves don't
// count: they read on the server.
const REQUESTS_PER_MINUTE = { trpc: 600, file: 120 } as const;

export function requestLimits(
  kind: keyof typeof REQUESTS_PER_MINUTE,
  userId: string,
): UsageLimit[] {
  return [
    { key: `${kind}:user:${userId}`, max: REQUESTS_PER_MINUTE[kind], windowMs: MINUTE },
  ];
}

// "in 4 minutes", "in 1 hour": for the message someone sees at a limit.
export function waitText(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const [amount, unit] =
    minutes < 60 ? [minutes, "minute"] : [Math.ceil(minutes / 60), "hour"];
  return `in ${amount} ${unit}${amount === 1 ? "" : "s"}`;
}
