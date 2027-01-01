import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { getDb } from "@/db";
import { currentVersion } from "@/lib/version";
import { hasPlatformAdmin } from "@/modules/platform/service";
import {
  getUpdateChecksEnabled,
  getUpdateStatus,
  isCloudInstance,
  setUpdateChecksEnabled,
} from "@/server/updates";

import { createTRPCRouter, permissionProcedure, platformAdminProcedure } from "../init";

const updateChecksSchema = z.object({ enabled: z.boolean() });

const instanceSettings = async () => ({
  isCloudInstance: isCloudInstance(),
  currentVersion: currentVersion(),
  updateChecksEnabled: await getUpdateChecksEnabled(),
});

// Settings of the whole instance, which live outside the business tenancy model
// (see db/schema.ts's instance_settings). They belong to the platform admins
// (System Administration). Only an instance that has none leaves them to its
// businesses, in Settings -> System (#7311).
export const systemRouter = createTRPCRouter({
  settings: platformAdminProcedure.query(instanceSettings),

  setUpdateChecksEnabled: platformAdminProcedure
    .input(updateChecksSchema)
    .mutation(async ({ input }) => {
      await setUpdateChecksEnabled(input.enabled);
      return { ok: true };
    }),

  // Null when there is nothing for a business to manage here.
  businessSettings: permissionProcedure("settings.manageUpdates").query(async () =>
    isCloudInstance() || (await hasPlatformAdmin(getDb())) ? null : instanceSettings(),
  ),

  setUpdateChecksEnabledByBusiness: permissionProcedure("settings.manageUpdates")
    .input(updateChecksSchema)
    .mutation(async ({ input }) => {
      if (await hasPlatformAdmin(getDb())) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only a platform admin can change this, in System Administration",
        });
      }
      await setUpdateChecksEnabled(input.enabled);
      return { ok: true };
    }),

  // Backs the update-available banner. Gated like the rest of this router:
  // only whoever can act on an update (turn checks off, pull a new image)
  // sees the prompt.
  updateStatus: permissionProcedure("settings.manageUpdates").query(() =>
    getUpdateStatus(),
  ),
});
