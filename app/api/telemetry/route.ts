import { getIp } from "better-auth/api";

import { getDb } from "@/db";
import { clientIpOptions } from "@/server/sign-in-limit";
import { readReport, saveReport } from "@/server/telemetry/receive";
import { isCloudInstance } from "@/server/updates";
import { takeUse, telemetryLimits } from "@/server/usage-limit";

// Where other installs send their daily report (#8161). It exists on
// app.useclerq.net only; everywhere else it is a 404.
export async function POST(req: Request): Promise<Response> {
  if (!isCloudInstance()) return new Response("Not found", { status: 404 });
  const ip = getIp(req.headers, { advanced: { ipAddress: clientIpOptions() } });
  if (takeUse(telemetryLimits(ip)) > 0) return new Response("Too many reports", { status: 429 });
  const report = await readReport(req);
  if (!report) return new Response("Not a report", { status: 400 });
  return (await saveReport(getDb(), report))
    ? new Response(null, { status: 204 })
    : new Response("Too many reports", { status: 429 });
}
