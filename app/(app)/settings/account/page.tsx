import type { Metadata } from "next";

import { Pager } from "@/components/pager";
import { SecondStepCard } from "@/components/second-step-card";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getRequestSession } from "@/server/request-scope";
import { caller } from "@/server/trpc/server";

import { HistoryCard } from "./history-card";
import { PasswordCard } from "./password-card";
import { SessionsCard } from "./sessions-card";

export const metadata: Metadata = {
  title: "Your account - Clerq",
};

export const dynamic = "force-dynamic";

const PAGE_SIZE = 10;

export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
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

  const { page: pageParam } = await searchParams;
  const page = Math.min(100_000, Math.max(1, Math.floor(Number(pageParam)) || 1));
  const [{ email, hasPassword, hasSecondStep, sessions }, history] = await Promise.all([
    caller.account.overview(),
    caller.account.history({ page, pageSize: PAGE_SIZE }),
  ]);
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
      <HistoryCard items={history.items} />
      <Pager page={page} pageSize={PAGE_SIZE} total={history.total} basePath="/settings/account" />
    </div>
  );
}
