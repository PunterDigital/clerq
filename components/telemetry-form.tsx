"use client";

import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { useTRPC } from "@/server/trpc/client";
import type { TelemetryOverview } from "@/server/telemetry/send";

// What this install reports to the Clerq project (#8161). Platform admins see
// both choices; on an instance without one, its owners can switch the count off.
export function TelemetryForm({
  initial,
  platformAdmin = false,
}: {
  initial: TelemetryOverview;
  platformAdmin?: boolean;
}) {
  const router = useRouter();
  const trpc = useTRPC();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [details, setDetails] = useState(initial.details);

  const saveEnabled = useMutation(
    (platformAdmin
      ? trpc.system.setTelemetryEnabled
      : trpc.system.setTelemetryEnabledByBusiness
    ).mutationOptions({
      onSuccess: () => router.refresh(),
      onError: () => setEnabled(initial.enabled),
    }),
  );
  const saveDetails = useMutation(
    trpc.system.setTelemetryDetails.mutationOptions({
      onSuccess: () => router.refresh(),
      onError: () => setDetails(initial.details),
    }),
  );
  const error = saveEnabled.error ?? saveDetails.error;
  const sending = enabled && !initial.blockedByEnv;
  const report = details ? { ...initial.basic, details: initial.extra } : initial.basic;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Usage reports</CardTitle>
        <CardDescription>For this whole self-hosted instance</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {initial.blockedByEnv ? (
          <p className="text-sm text-muted-foreground">
            Switched off by CLERQ_TELEMETRY in the environment of this server.
          </p>
        ) : null}
        <div className="flex items-start gap-2">
          <input
            id="telemetry"
            type="checkbox"
            checked={sending}
            disabled={saveEnabled.isPending || initial.blockedByEnv}
            onChange={(e) => {
              setEnabled(e.target.checked);
              saveEnabled.mutate({ enabled: e.target.checked });
            }}
            className="mt-1 h-4 w-4 rounded border shadow-xs accent-primary"
          />
          <div className="flex flex-col gap-1">
            <Label htmlFor="telemetry">Count this install</Label>
            <p className="text-sm text-muted-foreground">
              Once a day, sends a random number and the Clerq version to
              app.useclerq.net, so we know how many installs there are. No IP
              address is stored there.
            </p>
          </div>
        </div>
        {platformAdmin ? (
          <div className="flex items-start gap-2">
            <input
              id="telemetryDetails"
              type="checkbox"
              checked={sending && details}
              disabled={saveDetails.isPending || !sending}
              onChange={(e) => {
                setDetails(e.target.checked);
                saveDetails.mutate({ enabled: e.target.checked });
              }}
              className="mt-1 h-4 w-4 rounded border shadow-xs accent-primary"
            />
            <div className="flex flex-col gap-1">
              <Label htmlFor="telemetryDetails">Also send technical details</Label>
              <p className="text-sm text-muted-foreground">
                Adds the operating system, server type, database version and a
                rough number of users. Never names, email addresses, clients or
                amounts.
              </p>
            </div>
          </div>
        ) : null}
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">
            {sending ? "This is exactly what is sent" : "Nothing is sent"}
          </p>
          {sending ? (
            <pre
              aria-label="Report"
              className="overflow-x-auto rounded-md border bg-muted p-3 font-mono text-xs"
            >
              {JSON.stringify(report, null, 2)}
            </pre>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error.message}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
