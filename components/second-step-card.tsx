"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authClient } from "@/lib/auth-client";

type Setup = { qr: string; secret: string; codes: string[] };

// An authenticator app as a second step at sign-in (#7838). The password is
// asked for every change: a browser left open must not be enough.
export function SecondStepCard({ enabled }: { enabled: boolean }) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<{ code?: string; message?: string } | null>) {
    setError(null);
    setPending(true);
    const failed = await action();
    setPending(false);
    if (!failed) return;
    setError(
      failed.code === "INVALID_PASSWORD"
        ? "The password is not right"
        : failed.code === "INVALID_CODE"
          ? "That code is not right. Use the newest one in the app."
          : (failed.message ?? "That did not work. Please try again."),
    );
  }

  const start = () =>
    run(async () => {
      const { data, error: failed } = await authClient.twoFactor.enable({ password });
      if (failed) return failed;
      const { renderSVG } = await import("uqr");
      setPassword("");
      setSetup({
        qr: `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(data.totpURI, { border: 2 }))}`,
        secret: new URL(data.totpURI).searchParams.get("secret") ?? "",
        codes: data.backupCodes,
      });
      return null;
    });

  const confirm = () =>
    run(async () => {
      const { error: failed } = await authClient.twoFactor.verifyTotp({ code: code.trim() });
      if (failed) return failed;
      setCodes(setup?.codes ?? []);
      setSetup(null);
      setCode("");
      return null;
    });

  const renewCodes = () =>
    run(async () => {
      const { data, error: failed } = await authClient.twoFactor.generateBackupCodes({ password });
      if (failed) return failed;
      setPassword("");
      setCodes(data.backupCodes);
      return null;
    });

  const turnOff = () =>
    run(async () => {
      const { error: failed } = await authClient.twoFactor.disable({ password });
      if (failed) return failed;
      setPassword("");
      router.refresh();
      return null;
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Second step at sign-in</CardTitle>
        <CardDescription>
          {enabled || codes
            ? "On. After your password, Clerq asks for a code from your authenticator app."
            : "Off. Turn it on, and after your password Clerq asks for a code from an authenticator app on your phone. Signing in with Google is not affected: Google has its own second step."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {codes ? (
          <div role="status" className="flex flex-col gap-3 rounded-md border px-3 py-2.5">
            <p className="text-sm font-medium">
              Keep these recovery codes somewhere safe. You won&apos;t see them again.
            </p>
            <p className="text-sm text-muted-foreground">
              Each one works once, in place of a code from the app, if you lose your phone.
            </p>
            <ul data-testid="recovery-codes" className="grid grid-cols-2 gap-1 font-mono text-sm">
              {codes.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void navigator.clipboard.writeText(codes.join("\n"))}
              >
                Copy codes
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setCodes(null);
                  router.refresh();
                }}
              >
                I have saved them
              </Button>
            </div>
          </div>
        ) : setup ? (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            <p className="text-sm">
              Scan this with your authenticator app, then type the code it shows.
            </p>
            {/* eslint-disable-next-line @next/next/no-img-element -- made in the browser */}
            <img src={setup.qr} alt="QR code for your authenticator app" className="size-48" />
            <p className="text-sm text-muted-foreground">
              Can&apos;t scan it? Type this key into the app:{" "}
              <code data-testid="second-step-key" className="break-all">
                {setup.secret}
              </code>
            </p>
            <div className="flex flex-col gap-2">
              <Label htmlFor="second-step-code">Code from the app</Label>
              <Input
                id="second-step-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={pending}>
                Turn on
              </Button>
              <Button type="button" variant="ghost" onClick={() => setSetup(null)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void (enabled ? renewCodes() : start());
            }}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor="second-step-password">Your password</Label>
              <Input
                id="second-step-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            <div className="flex gap-2">
              <Button type="submit" variant={enabled ? "outline" : "default"} disabled={pending}>
                {enabled ? "New recovery codes" : "Set up"}
              </Button>
              {enabled ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending || !password}
                  onClick={() => void turnOff()}
                >
                  Turn off
                </Button>
              ) : null}
            </div>
          </form>
        )}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
