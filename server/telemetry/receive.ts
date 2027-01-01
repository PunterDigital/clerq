import { count, desc, eq, gte, lt, sql } from "drizzle-orm";

import { schema, type Db } from "@/db";

import { reportSchema, type Report } from "./report";

// The receiving side of the daily reports (#8161), on app.useclerq.net only.
// It keeps one row per install and no IP addresses: the limit per sender lives
// in memory (server/usage-limit.ts), for an hour.

const { telemetryInstall } = schema;

const KEEP_DAYS = 90;
const MAX_BODY_BYTES = 2_000;
const MAX_NEW_INSTALLS_PER_DAY = 500;

// Null when the body is too large or isn't a report.
export async function readReport(req: Request): Promise<Report | null> {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    const parsed = reportSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// False when today's room for new installs is used up. Details an install no
// longer sends are removed.
export async function saveReport(db: Db, { installId, version, details }: Report): Promise<boolean> {
  const values = {
    version,
    os: details?.os ?? null,
    architecture: details?.architecture ?? null,
    serverType: details?.serverType ?? null,
    databaseVersion: details?.databaseVersion ?? null,
    users: details?.users ?? null,
    lastSeenOn: sql`current_date`,
  };
  const updated = await db
    .update(telemetryInstall)
    .set(values)
    .where(eq(telemetryInstall.installId, installId))
    .returning({ installId: telemetryInstall.installId });
  if (updated.length > 0) return true;

  const [today] = await db
    .select({ n: count() })
    .from(telemetryInstall)
    .where(gte(telemetryInstall.firstSeenOn, sql`current_date`));
  if (today.n >= MAX_NEW_INSTALLS_PER_DAY) return false;
  await db
    .insert(telemetryInstall)
    .values({ installId, ...values })
    .onConflictDoUpdate({ target: telemetryInstall.installId, set: values });
  return true;
}

export async function removeOldInstalls(db: Db): Promise<void> {
  await db
    .delete(telemetryInstall)
    .where(lt(telemetryInstall.lastSeenOn, sql`current_date - ${KEEP_DAYS}::int`));
}

// Installs that reported in the last seven days, and what they run.
export async function getInstallTotals(db: Db) {
  const active = gte(telemetryInstall.lastSeenOn, sql`current_date - 6`);
  const by = (
    column:
      | typeof telemetryInstall.version
      | typeof telemetryInstall.os
      | typeof telemetryInstall.architecture
      | typeof telemetryInstall.serverType
      | typeof telemetryInstall.databaseVersion
      | typeof telemetryInstall.users,
  ) =>
    db
      .select({ value: column, installs: count() })
      .from(telemetryInstall)
      .where(active)
      .groupBy(column)
      .orderBy(desc(count()), column)
      .limit(20);
  const [versions, os, architecture, serverType, databaseVersion, users] = await Promise.all([
    by(telemetryInstall.version),
    by(telemetryInstall.os),
    by(telemetryInstall.architecture),
    by(telemetryInstall.serverType),
    by(telemetryInstall.databaseVersion),
    by(telemetryInstall.users),
  ]);
  const [total] = await db.select({ n: count() }).from(telemetryInstall).where(active);
  return {
    total: total.n,
    groups: [
      { label: "Version", rows: versions },
      { label: "Operating system", rows: os },
      { label: "Architecture", rows: architecture },
      { label: "Server type", rows: serverType },
      { label: "Database version", rows: databaseVersion },
      { label: "Users", rows: users },
    ],
  };
}

export type InstallTotals = Awaited<ReturnType<typeof getInstallTotals>>;
