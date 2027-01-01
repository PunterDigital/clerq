"use client";

import { useState } from "react";

import { authClient } from "@/lib/auth-client";

import styles from "../auth.module.css";

// Shown after the right password when the account has a second step (#7838).
export function SecondStepForm({ onDone, onRestart }: { onDone: () => void; onRestart: () => void }) {
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setPending(true);
    const body = { code: code.trim() };
    const { error: failed } = recovery
      ? await authClient.twoFactor.verifyBackupCode(body)
      : await authClient.twoFactor.verifyTotp(body);
    if (!failed) return onDone();
    setPending(false);
    setCode("");
    setError(
      failed.code === "INVALID_CODE" || failed.code === "INVALID_BACKUP_CODE"
        ? "That code is not right. Please try again."
        : failed.code === "INVALID_TWO_FACTOR_COOKIE"
          ? "This took too long. Start again with your password."
          : (failed.message ?? "Could not sign you in"),
    );
  }

  return (
    <>
      <h1 className={styles.formTitle}>One more step</h1>
      <p className={`${styles.formSub} ${styles.formSubSpaced}`}>
        {recovery
          ? "Enter one of the recovery codes you saved. Each works once."
          : "Enter the code your authenticator app shows for Clerq."}
      </p>
      <form onSubmit={handleSubmit}>
        <div className={`${styles.field} ${styles.fieldLast}`}>
          <label htmlFor="code">{recovery ? "Recovery code" : "Code"}</label>
          <input
            id="code"
            key={String(recovery)}
            inputMode={recovery ? "text" : "numeric"}
            autoComplete="one-time-code"
            autoFocus
            required
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
        </div>
        {error ? (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        ) : null}
        <button type="submit" className={styles.submit} disabled={pending}>
          {pending ? "Signing in" : "Sign in"}
        </button>
      </form>
      <p className={styles.terms}>
        <button
          type="button"
          className={styles.linkButton}
          onClick={() => {
            setRecovery(!recovery);
            setCode("");
            setError(null);
          }}
        >
          {recovery ? "Use the app instead" : "Use a recovery code"}
        </button>
        {" · "}
        <button type="button" className={styles.linkButton} onClick={onRestart}>
          Start again
        </button>
      </p>
    </>
  );
}
