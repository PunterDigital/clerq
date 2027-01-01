"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { authClient } from "@/lib/auth-client";

import styles from "../auth.module.css";
import { AuthToggle, GoogleButton } from "../auth-shell";
import { SecondStepForm } from "./second-step-form";

export function SignInForm({
  googleEnabled,
  canResetPassword,
  redirectTo,
}: {
  googleEnabled: boolean;
  canResetPassword: boolean;
  redirectTo?: string;
}) {
  const router = useRouter();
  const destination = redirectTo ?? "/";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [secondStep, setSecondStep] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setPending(true);
    const { data, error: signInError } = await authClient.signIn.email({
      email,
      password,
    });
    if (signInError) {
      setPending(false);
      setError(
        signInError.code === "EMAIL_NOT_VERIFIED"
          ? "Please confirm your email address first. We have sent you a mail with a link. Sign in again after you have used it."
          : (signInError.message ?? "Could not sign you in"),
      );
      return;
    }
    if ("twoFactorRedirect" in data && data.twoFactorRedirect) {
      setPending(false);
      setSecondStep(true);
      return;
    }
    enter();
  }

  function enter() {
    router.push(destination);
    router.refresh();
  }

  if (secondStep) {
    return (
      <SecondStepForm
        onDone={enter}
        onRestart={() => {
          setPassword("");
          setSecondStep(false);
        }}
      />
    );
  }

  return (
    <>
      <AuthToggle active="signin" redirectTo={redirectTo} />
      <h1 className={styles.formTitle}>Welcome back</h1>
      <p className={styles.formSub}>Sign in to pick up where you left off.</p>

      {googleEnabled ? (
        <GoogleButton
          disabled={pending}
          onClick={() =>
            authClient.signIn.social({
              provider: "google",
              callbackURL: destination,
            })
          }
        />
      ) : null}

      <form onSubmit={handleSubmit}>
        <div className={styles.field}>
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            autoComplete="email"
            required
            placeholder="you@studio.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        <div className={`${styles.field} ${styles.fieldLast}`}>
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            placeholder="••••••••"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        {error ? (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        ) : null}
        <button type="submit" className={styles.submit} disabled={pending}>
          {pending ? (
            <>
              <span className={styles.spinner} />
              Signing in
            </>
          ) : (
            "Sign in"
          )}
        </button>
      </form>
      {canResetPassword ? (
        <p className={styles.terms}>
          <Link href="/forgot-password" className={styles.termsLink}>
            Forgot password?
          </Link>
        </p>
      ) : null}
    </>
  );
}
