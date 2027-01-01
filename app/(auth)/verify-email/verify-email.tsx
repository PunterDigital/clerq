"use client";

import Link from "next/link";
import { useState } from "react";

import { authClient } from "@/lib/auth-client";

import styles from "../auth.module.css";

// A button, not an automatic check: mail scanners open links too, and only a
// person should be able to confirm the address.
export function VerifyEmail({ token, redirectTo }: { token: string; redirectTo?: string }) {
  const [state, setState] = useState<"idle" | "pending" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  const signIn = `/sign-in${redirectTo ? `?redirect=${encodeURIComponent(redirectTo)}` : ""}`;

  async function confirm() {
    setError(null);
    setState("pending");
    const { error: failed } = await authClient.verifyEmail({ query: { token } });
    setState(failed ? "idle" : "done");
    if (failed) {
      setError(
        failed.status === 401
          ? "This link has expired or is not complete. Sign in to get a new one."
          : "Could not confirm your address. Please try again.",
      );
    }
  }

  if (state === "done") {
    return (
      <>
        <h1 className={styles.formTitle}>Email address confirmed</h1>
        <p className={`${styles.formSub} ${styles.formSubSpaced}`}>You can sign in now.</p>
        <Link href={signIn} className={styles.submit}>
          Go to sign in
        </Link>
      </>
    );
  }

  return (
    <>
      <h1 className={styles.formTitle}>Confirm your email address</h1>
      <p className={`${styles.formSub} ${styles.formSubSpaced}`}>
        One click, and your account is ready to use.
      </p>
      {error ? (
        <p role="alert" className={styles.error}>
          {error} <Link href={signIn} className={styles.consentLink}>Go to sign in</Link>
        </p>
      ) : null}
      <button
        type="button"
        className={styles.submit}
        disabled={state === "pending"}
        onClick={confirm}
      >
        {state === "pending" ? "Confirming" : "Confirm my address"}
      </button>
    </>
  );
}
