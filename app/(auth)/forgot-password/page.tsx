import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { isMailConfigured } from "@/lib/mail-config";

import { AuthShell } from "../auth-shell";
import { ForgotPasswordForm } from "./forgot-password-form";

export const metadata: Metadata = {
  title: "Forgot your password - Clerq",
};

// Per request: the mail settings are read at runtime, not at build time.
export const dynamic = "force-dynamic";

export default function ForgotPasswordPage() {
  if (!isMailConfigured()) notFound();
  return (
    <AuthShell>
      <ForgotPasswordForm />
    </AuthShell>
  );
}
