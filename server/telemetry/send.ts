import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { and, count, eq, isNull, lte, or, sql } from "drizzle-orm";

import { schema, type Db } from "@/db";
import { RELEASE_TAG } from "@/lib/semver";
import { currentVersion } from "@/lib/version";
import { isCloudInstance } from "@/server/updates";

import { userRange, type Report, type ReportDetails } from "./report";

// Tells the Clerq project once a day that this install exists (#8161): a random
// number and the version, see ./report.ts. On by default. Off with
// CLERQ_TELEMETRY=0, or with the setting in System Administration. Builds
// without a release version (development, built from source) never report.

const REPORT_URL = "https://app.useclerq.net/api/telemetry";

const { instanceSettings } = schema;
const SINGLETON = "singleton";

export function telemetryBlockedByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return ["0", "false", "off", "no"].includes(env.CLERQ_TELEMETRY?.trim().toLowerCase() ?? "");
}

export async function getTelemetrySettings(
  db: Db,
): Promise<{ enabled: boolean; details: boolean; installId: string | null }> {
  const [row] = await db
    .select({
      enabled: instanceSettings.telemetryEnabled,
      details: instanceSettings.telemetryDetails,
      installId: instanceSettings.installId,
    })
    .from(instanceSettings)
    .where(eq(instanceSettings.id, SINGLETON));
  return row ?? { enabled: true, details: false, installId: null };
}

// Switching off forgets the number: an install that is switched on again later
// counts as a new one.
export async function setTelemetryEnabled(db: Db, enabled: boolean): Promise<void> {
  const values = {
    telemetryEnabled: enabled,
    ...(enabled ? {} : { installId: null, telemetryNextAt: null }),
  };
  await saveSettings(db, values);
}

export async function setTelemetryDetails(db: Db, details: boolean): Promise<void> {
  await saveSettings(db, { telemetryDetails: details });
}

async function saveSettings(
  db: Db,
  values: Partial<typeof instanceSettings.$inferInsert>,
): Promise<void> {
  await db
    .insert(instanceSettings)
    .values({ id: SINGLETON, ...values })
    .onConflictDoUpdate({
      target: instanceSettings.id,
      set: { ...values, updatedAt: new Date() },
    });
}

export async function collectDetails(db: Db): Promise<ReportDetails> {
  const [row] = await db
    .select({
      users: count(),
      postgres: sql<string>`(current_setting('server_version_num')::int / 10000)::text`,
    })
    .from(schema.user);
  return {
    os: process.platform,
    architecture: process.arch,
    serverType: serverType(),
    databaseVersion: row.postgres,
    users: userRange(row.users),
  };
}

function serverType(): ReportDetails["serverType"] {
  if (process.env.KUBERNETES_SERVICE_HOST) return "kubernetes";
  return existsSync("/.dockerenv") ? "docker" : "other";
}

// Called with every sweep of the scheduler; does nothing until a report is due.
// The first one goes out a day after the install (or the update that brought
// this), so there is time to switch it off. Claiming the day before sending
// keeps two servers on one database from both reporting, and a report that
// fails is simply skipped until the next day.
export async function sendDueReport(
  db: Db,
  deps: { fetch?: typeof fetch } = {},
): Promise<"sent" | "not due" | "off" | "failed"> {
  const version = currentVersion();
  if (!version || !RELEASE_TAG.test(version) || isCloudInstance() || telemetryBlockedByEnv()) {
    return "off";
  }
  if (!(await getTelemetrySettings(db)).enabled) return "off";

  const tomorrow = sql`now() + interval '1 day'`;
  const installId = randomUUID();
  await db
    .insert(instanceSettings)
    .values({ id: SINGLETON, installId, telemetryNextAt: tomorrow })
    .onConflictDoUpdate({
      target: instanceSettings.id,
      set: {
        installId: sql`coalesce(${instanceSettings.installId}, ${installId}::uuid)`,
        telemetryNextAt: sql`coalesce(${instanceSettings.telemetryNextAt}, ${tomorrow})`,
      },
      setWhere: or(isNull(instanceSettings.installId), isNull(instanceSettings.telemetryNextAt)),
    });
  const [due] = await db
    .update(instanceSettings)
    .set({ telemetryNextAt: tomorrow })
    .where(
      and(
        eq(instanceSettings.id, SINGLETON),
        eq(instanceSettings.telemetryEnabled, true),
        lte(instanceSettings.telemetryNextAt, sql`now()`),
      ),
    )
    .returning({
      installId: instanceSettings.installId,
      details: instanceSettings.telemetryDetails,
    });
  if (!due?.installId) return "not due";

  const report: Report = {
    installId: due.installId,
    version,
    ...(due.details ? { details: await collectDetails(db) } : {}),
  };
  try {
    const answer = await (deps.fetch ?? fetch)(REPORT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    return answer.ok ? "sent" : "failed";
  } catch {
    // No internet access is a normal way to run Clerq: nothing to report.
    return "failed";
  }
}

// What the settings pages show: the choices, and exactly what goes out.
export async function getTelemetryOverview(db: Db) {
  const { enabled, details, installId } = await getTelemetrySettings(db);
  const basic = {
    installId: installId ?? "(a random number, made before the first report)",
    version: currentVersion() ?? "(none: a build without a release version never reports)",
  };
  return {
    enabled,
    details,
    blockedByEnv: telemetryBlockedByEnv(),
    basic,
    extra: await collectDetails(db),
  };
}

export type TelemetryOverview = Awaited<ReturnType<typeof getTelemetryOverview>>;
