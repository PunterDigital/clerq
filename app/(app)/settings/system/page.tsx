import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { getRequestMembership, getRequestSession } from "@/server/request-scope";
import { caller } from "@/server/trpc/server";

import { TelemetryForm } from "@/components/telemetry-form";
import { UpdateChecksForm } from "@/components/update-checks-form";

export const metadata: Metadata = {
  title: "System - Clerq",
};

export const dynamic = "force-dynamic";

export default async function SystemSettingsPage() {
  const session = await getRequestSession();
  const membership = session
    ? await getRequestMembership(session.user.id)
    : null;
  const canManageUpdates =
    membership?.permissions.has("settings.manageUpdates") ?? false;
  const systemSettings = canManageUpdates
    ? await caller.system.businessSettings()
    : null;

  // Owners and admins only, and only when the instance has no platform admin and
  // isn't the cloud one - anyone else is sent back to General.
  if (!systemSettings) {
    redirect("/settings");
  }

  return (
    <div className="flex flex-col gap-6">
      <UpdateChecksForm
        initial={{
          currentVersion: systemSettings.currentVersion,
          updateChecksEnabled: systemSettings.updateChecksEnabled,
        }}
      />
      <TelemetryForm initial={systemSettings.telemetry} />
    </div>
  );
}
