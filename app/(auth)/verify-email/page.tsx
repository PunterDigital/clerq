import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { isEmailVerificationRequired } from "@/lib/mail-config";
import { safeRedirect } from "@/lib/safe-redirect";

import { AuthShell } from "../auth-shell";
import { VerifyEmail } from "./verify-email";

export const metadata: Metadata = {
  title: "Confirm your email address - Clerq",
  referrer: "no-referrer",
};

export const dynamic = "force-dynamic";

// Where the link in the verification mail leads (#7204).
export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; redirect?: string }>;
}) {
  if (!isEmailVerificationRequired()) notFound();
  const { token, redirect } = await searchParams;
  return (
    <AuthShell>
      <VerifyEmail token={String(token ?? "")} redirectTo={safeRedirect(redirect)} />
    </AuthShell>
  );
}
