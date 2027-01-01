"use client";

import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDate } from "@/lib/format";
import { useTRPC } from "@/server/trpc/client";

type Session = {
  id: string;
  device: string;
  ipAddress: string | null;
  signedInAt: Date;
  lastActiveAt: Date;
  isCurrent: boolean;
};

export function SessionsCard({ sessions }: { sessions: Session[] }) {
  const router = useRouter();
  const trpc = useTRPC();
  const refresh = { onSuccess: () => router.refresh() };
  const end = useMutation(trpc.account.endSession.mutationOptions(refresh));
  const endOthers = useMutation(trpc.account.endOtherSessions.mutationOptions(refresh));
  const error = end.error ?? endOthers.error;
  const pending = end.isPending || endOthers.isPending;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Where you are signed in</CardTitle>
        <CardDescription>
          End any session you don&apos;t recognise, then change your password.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {sessions.map((session) => (
          <div
            key={session.id}
            data-testid="session-row"
            className="flex items-center gap-3 rounded-md border px-3 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{session.device}</div>
              <div className="text-xs break-words text-muted-foreground">
                {session.ipAddress ? `${session.ipAddress} · ` : null}
                signed in {formatDate(session.signedInAt)} · last active{" "}
                {formatDate(session.lastActiveAt)}
              </div>
            </div>
            {session.isCurrent ? (
              <span className="text-xs text-muted-foreground">This session</span>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                aria-label={`End the session of ${session.device}`}
                onClick={() => end.mutate({ sessionId: session.id })}
              >
                End session
              </Button>
            )}
          </div>
        ))}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error.message}
          </p>
        ) : null}
        {sessions.length > 1 ? (
          <Button
            type="button"
            variant="outline"
            className="self-start"
            disabled={pending}
            onClick={() => endOthers.mutate()}
          >
            End all other sessions
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
