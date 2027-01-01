"use client";

import Link from "next/link";
import { useState } from "react";

import { authClient } from "@/lib/auth-client";

import styles from "../auth.module.css";

export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setPending(true);
    const { error: failed } = await authClient.requestPasswordReset({ email });
    setPending(false);
    if (failed) setError(failed.message ?? "Could not send the mail. Please try again.");
    else setSentTo(email);
  }

  if (sentTo) {
    return (
      <div role="status">
        <h1 className={styles.formTitle}>Check your mail</h1>
        <p className={`${styles.formSub} ${styles.formSubSpaced}`}>
          If {sentTo} has a Clerq account, a mail with a link to choose a new
          password is on its way. The link works for one hour.
        </p>
        <Link href="/sign-in" className={styles.consentLink}>
          Back to sign in
        </Link>
      </div>
    );
  }

  return (
    <>
      <h1 className={styles.formTitle}>Forgot your password?</h1>
      <p className={`${styles.formSub} ${styles.formSubSpaced}`}>
        We&apos;ll send you a link to choose a new one.
      </p>
      <form onSubmit={handleSubmit}>
        <div className={`${styles.field} ${styles.fieldLast}`}>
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
        {error ? (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        ) : null}
        <button type="submit" className={styles.submit} disabled={pending}>
          {pending ? "Sending" : "Send the link"}
        </button>
      </form>
      <p className={styles.terms}>
        <Link href="/sign-in" className={styles.termsLink}>
          Back to sign in
        </Link>
      </p>
    </>
  );
}
