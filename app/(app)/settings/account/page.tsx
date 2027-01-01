import type { Metadata } from "next";

import { SecondStepCard } from "@/components/second-step-card";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getRequestSession } from "@/server/request-scope";
import { caller } from "@/server/trpc/server";

import { PasswordCard } from "./password-card";
import { SessionsCard } from "./sessions-card";

export const metadata: Metadata = {
  title: "Your account - Clerq",
};

export const dynamic = "force-dynamic";

export default async function AccountPage() {
  // The forms below act on the browser's own session, which is the platform
  // admin's while they view the app as someone else.
  if ((await getRequestSession())?.impersonation) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Account</CardTitle>
          <CardDescription>Not available while viewing as another user.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const { email, hasPassword, hasSecondStep, sessions } = await caller.account.overview();
  return (
    <div className="flex flex-col gap-6">
      {hasPassword ? (
        <>
          <PasswordCard email={email} />
          <SecondStepCard enabled={hasSecondStep} />
        </>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Password</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            You sign in to {email} with Google, so this account has no password.
          </CardContent>
        </Card>
      )}
      <SessionsCard sessions={sessions} />
    </div>
  );
}
