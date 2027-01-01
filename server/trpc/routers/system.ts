import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { getDb } from "@/db";
import { currentVersion } from "@/lib/version";
import { hasPlatformAdmin } from "@/modules/platform/service";
import { getInstallTotals } from "@/server/telemetry/receive";
import {
  getTelemetryOverview,
  setTelemetryDetails,
  setTelemetryEnabled,
} from "@/server/telemetry/send";
import {
  getUpdateChecksEnabled,
  getUpdateStatus,
  isCloudInstance,
  setUpdateChecksEnabled,
} from "@/server/updates";

import { createTRPCRouter, permissionProcedure, platformAdminProcedure } from "../init";

const switchSchema = z.object({ enabled: z.boolean() });

const instanceSettings = async () => ({
  isCloudInstance: isCloudInstance(),
  currentVersion: currentVersion(),
  updateChecksEnabled: await getUpdateChecksEnabled(),
  telemetry: await getTelemetryOverview(getDb()),
});

async function refuseWithPlatformAdmin(): Promise<void> {
  if (await hasPlatformAdmin(getDb())) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only a platform admin can change this, in System Administration",
    });
  }
}

// Settings of the whole instance, which live outside the business tenancy model
// (see db/schema.ts's instance_settings). They belong to the platform admins
// (System Administration). Only an instance that has none leaves them to its
// businesses, in Settings -> System (#7311).
export const systemRouter = createTRPCRouter({
  settings: platformAdminProcedure.query(instanceSettings),

  setUpdateChecksEnabled: platformAdminProcedure
    .input(switchSchema)
    .mutation(async ({ input }) => {
      await setUpdateChecksEnabled(input.enabled);
      return { ok: true };
    }),

  // Null when there is nothing for a business to manage here.
  businessSettings: permissionProcedure("settings.manageUpdates").query(async () =>
    isCloudInstance() || (await hasPlatformAdmin(getDb())) ? null : instanceSettings(),
  ),

  setUpdateChecksEnabledByBusiness: permissionProcedure("settings.manageUpdates")
    .input(switchSchema)
    .mutation(async ({ input }) => {
      await refuseWithPlatformAdmin();
      await setUpdateChecksEnabled(input.enabled);
      return { ok: true };
    }),

  // The daily report of this install (#8161).
  setTelemetryEnabled: platformAdminProcedure.input(switchSchema).mutation(async ({ input }) => {
    await setTelemetryEnabled(getDb(), input.enabled);
    return { ok: true };
  }),

  setTelemetryEnabledByBusiness: permissionProcedure("settings.manageUpdates")
    .input(switchSchema)
    .mutation(async ({ input }) => {
      await refuseWithPlatformAdmin();
      await setTelemetryEnabled(getDb(), input.enabled);
      return { ok: true };
    }),

  // More than the count is a platform admin's choice only.
  setTelemetryDetails: platformAdminProcedure.input(switchSchema).mutation(async ({ input }) => {
    await setTelemetryDetails(getDb(), input.enabled);
    return { ok: true };
  }),

  // The reports of other installs, which arrive on the managed cloud only.
  installTotals: platformAdminProcedure.query(async () =>
    isCloudInstance() ? getInstallTotals(getDb()) : null,
  ),

  // Backs the update-available banner. Gated like the rest of this router:
  // only whoever can act on an update (turn checks off, pull a new image)
  // sees the prompt.
  updateStatus: permissionProcedure("settings.manageUpdates").query(() =>
    getUpdateStatus(),
  ),
});
