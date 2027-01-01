"use client";

import { useState } from "react";

import { isAllowedRedirectTarget } from "@/lib/oauth-redirect";
import type { ConsentRequest } from "@/server/mcp/consent-request";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

// Posts the user's decision to the Better Auth `mcp` plugin consent endpoint
// and follows the redirect it returns (back to the connecting client). The
// session cookie is sent with the request, so the plugin knows who is
// approving; consent_code (when present) ties the approval to this exact
// pending authorization.
const CONSENT_ENDPOINT = "/api/auth/oauth2/consent";

// What approving really gives the app: everything the user may do or see
// themselves, whatever identity scopes it also asked for (#7240).
function AccessSummary({ request }: { request: ConsentRequest }) {
  const identity = [
    ...(request.sharesProfile ? ["name"] : []),
    ...(request.sharesEmail ? ["email address"] : []),
  ];
  return (
    <div
      className="rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground"
      data-testid="consent-access"
    >
      {request.access === "write" ? (
        <>
          <p className="mb-1 font-medium text-foreground">
            It gets full access to your business
          </p>
          <p>
            It can see, change and delete what you can: clients, projects,
            time, invoices, expenses, settings and your team. It can see your
            bank details, but it can&apos;t change them or invite an owner.
          </p>
        </>
      ) : (
        <>
          <p className="mb-1 font-medium text-foreground">
            It can see your whole business, but not change it
          </p>
          <p>
            It can read what you can: clients, projects, time, invoices,
            expenses, bank details and your team.
          </p>
        </>
      )}
      <p className="mt-2">
        If you switch to another business, it can use that one too.
      </p>
      {identity.length > 0 ? (
        <p className="mt-2">It also gets your {identity.join(" and ")}.</p>
      ) : null}
    </div>
  );
}

export function ConsentForm({
  request,
  consentCode,
}: {
  request: ConsentRequest | null;
  consentCode: string | null;
}) {
  const [pending, setPending] = useState<"accept" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(accept: boolean) {
    setError(null);
    setPending(accept ? "accept" : "deny");
    try {
      const res = await fetch(CONSENT_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          accept,
          ...(consentCode ? { consent_code: consentCode } : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`Consent failed (${res.status})`);
      }
      const data = (await res.json()) as { redirectURI?: string };
      if (data.redirectURI) {
        // Last line of defence: never navigate to a javascript: address here.
        if (!isAllowedRedirectTarget(data.redirectURI)) {
          throw new Error("This app's return address isn't allowed. Nothing was opened.");
        }
        window.location.href = data.redirectURI;
        return;
      }
      throw new Error("No redirect returned");
    } catch (err) {
      setPending(null);
      setError(err instanceof Error ? err.message : "Something went wrong");
    }
  }

  if (!request || !consentCode) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>This request has expired</CardTitle>
          <CardDescription>
            Nothing was connected. Start connecting again from the app you
            want to use with Clerq.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Authorize access</CardTitle>
        <CardDescription>
          <span className="font-medium text-foreground">
            {request.clientName}
          </span>{" "}
          wants to connect to your Clerq account.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <AccessSummary request={request} />
        <p className="text-sm text-muted-foreground" data-testid="consent-redirect">
          After you authorize, you go back to{" "}
          <span className="break-words font-medium text-foreground">
            {request.redirectTarget}
          </span>
          . Only authorize it if you started connecting this app yourself.
        </p>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex gap-3">
          <Button
            type="button"
            variant="outline"
            className="flex-1"
            disabled={pending !== null}
            onClick={() => decide(false)}
          >
            {pending === "deny" ? "Denying..." : "Deny"}
          </Button>
          <Button
            type="button"
            className="flex-1"
            disabled={pending !== null}
            onClick={() => decide(true)}
          >
            {pending === "accept" ? "Authorizing..." : "Authorize"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
