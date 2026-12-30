"use client";

import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { formatDate } from "@/lib/format";
import { useTRPC } from "@/server/trpc/client";

type ConnectedApp = {
  clientId: string;
  name: string;
  hosts: string[];
  access: "read" | "write";
  connectedAt: Date;
};

const ACCESS_LABEL = {
  read: "Can look, not change",
  write: "Full access",
} as const;

export function ConnectedApps({ apps }: { apps: ConnectedApp[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Connected apps</CardTitle>
        <CardDescription>
          AI apps that can use Clerq as you. Disconnect any you don&apos;t
          recognise or no longer use. They lose access at once.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {apps.length === 0 ? (
          <p className="text-sm text-muted-foreground">No apps connected.</p>
        ) : (
          apps.map((app) => <AppRow key={app.clientId} app={app} />)
        )}
      </CardContent>
    </Card>
  );
}

function AppRow({ app }: { app: ConnectedApp }) {
  const router = useRouter();
  const trpc = useTRPC();
  const [confirming, setConfirming] = useState(false);

  const disconnect = useMutation(
    trpc.connections.disconnect.mutationOptions({ onSuccess: () => router.refresh() }),
  );

  return (
    <div
      data-testid="connected-app-row"
      className="flex items-center gap-3 rounded-md border px-3 py-2.5"
    >
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{app.name}</div>
        <div className="text-xs break-words text-muted-foreground">
          {app.hosts.length > 0 ? `${app.hosts.join(", ")} · ` : null}
          {ACCESS_LABEL[app.access]} · connected {formatDate(app.connectedAt)}
        </div>
        {disconnect.error ? (
          <p role="alert" className="text-xs text-destructive">
            {disconnect.error.message}
          </p>
        ) : null}
      </div>
      {confirming ? (
        <>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={disconnect.isPending}
            onClick={() => disconnect.mutate({ clientId: app.clientId })}
          >
            {disconnect.isPending ? "Disconnecting..." : "Confirm disconnect"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Disconnect ${app.name}`}
          onClick={() => setConfirming(true)}
        >
          Disconnect
        </Button>
      )}
    </div>
  );
}
