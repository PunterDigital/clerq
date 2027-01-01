import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getDb } from "@/db";
import { SecondStepCard } from "@/components/second-step-card";
import { formatDate } from "@/lib/format";
import { getAdminAccess } from "@/modules/platform/second-step";
import { getEffectiveSession } from "@/server/session";

import { SystemAdminNav } from "./nav";

// Deliberately its own top-level route, outside the (app) group: a platform
// admin need not belong to any business, so this can't sit inside (app)'s
// layout, which redirects anyone without a membership to /onboarding. Every
// page here is per-request - the gate itself reads the session and the DB.
export const dynamic = "force-dynamic";

export default async function SystemAdminLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const session = await getEffectiveSession(await headers());
  if (!session) {
    redirect("/sign-in");
  }
  const access = await getAdminAccess(getDb(), session.user.id);
  if (!access) {
    redirect("/");
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-10 flex h-[var(--topbar-height)] shrink-0 items-center gap-4 border-b bg-[color-mix(in_srgb,var(--surface)_80%,transparent)] px-6 backdrop-blur-[10px] backdrop-saturate-[140%]">
        <span className="text-sm font-semibold">System Administration</span>
        <SystemAdminNav />
        <div className="flex-1" />
        <Link
          href="/"
          className="text-sm text-muted-foreground underline-offset-4 hover:underline"
        >
          Back to Clerq
        </Link>
      </header>
      <main className="mx-auto w-full max-w-[var(--content-max)] flex-1 px-6 py-8">
        {access.status === "due" ? (
          <p role="status" className="mb-6 rounded-md border px-4 py-3 text-sm">
            Platform admins need a second step at sign-in. These pages close for you on{" "}
            {formatDate(access.dueAt)} until you have one.{" "}
            <Link href="/system-admin/second-step" className="font-medium underline">
              Set it up
            </Link>
          </p>
        ) : null}
        {access.status === "closed" ? (
          <div className="flex flex-col gap-4">
            <p role="status" className="text-sm">
              Platform admins need a second step at sign-in. Turn it on to open System
              Administration again.
            </p>
            <SecondStepCard enabled={false} />
          </div>
        ) : (
          children
        )}
      </main>
    </div>
  );
}
