"use client";

import Link from "next/link";
import { useState } from "react";

import { authClient } from "@/lib/auth-client";

import styles from "../auth.module.css";

export function ResetPasswordForm({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [state, setState] = useState<"idle" | "pending" | "done" | "expired">("idle");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setState("pending");
    const { error: failed } = await authClient.resetPassword({ newPassword: password, token });
    if (!failed) return setState("done");
    if (failed.code === "INVALID_TOKEN") return setState("expired");
    setState("idle");
    setError(failed.message ?? "Could not save the password. Please try again.");
  }

  if (state === "done" || state === "expired") {
    const done = state === "done";
    return (
      <div role="status">
        <h1 className={styles.formTitle}>{done ? "Password changed" : "This link no longer works"}</h1>
        <p className={`${styles.formSub} ${styles.formSubSpaced}`}>
          {done
            ? "You are signed out everywhere. Sign in with your new password."
            : "It was used already, or it is more than an hour old."}
        </p>
        <Link href={done ? "/sign-in" : "/forgot-password"} className={styles.submit}>
          {done ? "Go to sign in" : "Get a new link"}
        </Link>
      </div>
    );
  }

  return (
    <>
      <h1 className={styles.formTitle}>Choose a new password</h1>
      <p className={`${styles.formSub} ${styles.formSubSpaced}`}>
        This signs you out on every device.
      </p>
      <form onSubmit={handleSubmit}>
        <div className={`${styles.field} ${styles.fieldLast}`}>
          <label htmlFor="password">New password</label>
          <input
            id="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            maxLength={128}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        {error ? (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        ) : null}
        <button type="submit" className={styles.submit} disabled={state === "pending"}>
          {state === "pending" ? "Saving" : "Save password"}
        </button>
      </form>
    </>
  );
}
