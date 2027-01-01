import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { SecondStepCard } from "@/components/second-step-card";
import { getDb } from "@/db";
import { getAdminAccess } from "@/modules/platform/second-step";
import { getRequestSession } from "@/server/request-scope";

export const metadata: Metadata = {
  title: "Second step at sign-in - Clerq",
};

export const dynamic = "force-dynamic";

// Here as well as in Settings: an admin who belongs to no business has no
// Settings. Once it is on, this leads back to the overview.
export default async function AdminSecondStepPage() {
  const session = await getRequestSession();
  const access = session && (await getAdminAccess(getDb(), session.user.id));
  if (access?.status !== "due") redirect("/system-admin");
  return <SecondStepCard enabled={false} />;
}
