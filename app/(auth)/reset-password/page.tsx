import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { isMailConfigured } from "@/lib/mail-config";

import { AuthShell } from "../auth-shell";
import { ResetPasswordForm } from "./reset-password-form";

export const metadata: Metadata = {
  title: "Choose a new password - Clerq",
  referrer: "no-referrer",
};

export const dynamic = "force-dynamic";

// Where the link in the password mail leads (#7839).
export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  if (!isMailConfigured()) notFound();
  const { token } = await searchParams;
  return (
    <AuthShell>
      <ResetPasswordForm token={String(token ?? "")} />
    </AuthShell>
  );
}
