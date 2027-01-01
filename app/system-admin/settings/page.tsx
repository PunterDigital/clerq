import type { Metadata } from "next";

import { TelemetryForm } from "@/components/telemetry-form";
import { UpdateChecksForm } from "@/components/update-checks-form";
import { caller } from "@/server/trpc/server";

export const metadata: Metadata = {
  title: "Settings - System Administration - Clerq",
};

export const dynamic = "force-dynamic";

export default async function SystemAdminSettingsPage() {
  const settings = await caller.system.settings();

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <h1 className="text-2xl">Settings</h1>
      {settings.isCloudInstance ? (
        <p className="text-sm text-muted-foreground">
          There is nothing to set here: this instance is updated centrally.
        </p>
      ) : (
        <>
          <UpdateChecksForm
            platformAdmin
            initial={{
              currentVersion: settings.currentVersion,
              updateChecksEnabled: settings.updateChecksEnabled,
            }}
          />
          <TelemetryForm platformAdmin initial={settings.telemetry} />
        </>
      )}
    </div>
  );
}
