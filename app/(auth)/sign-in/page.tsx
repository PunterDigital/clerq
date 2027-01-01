import type { Metadata } from "next";

import { safeRedirect } from "@/lib/safe-redirect";
import { isGoogleSsoEnabled } from "@/server/auth";

import { AuthShell } from "../auth-shell";
import { SignInForm } from "./sign-in-form";

export const metadata: Metadata = {
  title: "Sign in - Clerq",
};

// Rendered per request so the Google button reflects the runtime env of
// the self-hosted instance, not whatever was set at image build time.
export const dynamic = "force-dynamic";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ redirect?: string }>;
}) {
  const { redirect } = await searchParams;
  return (
    <AuthShell>
      <SignInForm
        googleEnabled={isGoogleSsoEnabled()}
        redirectTo={safeRedirect(redirect)}
      />
    </AuthShell>
  );
}
