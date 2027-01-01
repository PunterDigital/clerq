import { getDb } from "@/db";
import { mailConfig } from "@/lib/mail-config";
import { safeRedirect } from "@/lib/safe-redirect";
import { sendMail, type Mail } from "@/server/mail";
import { accountKey, takeTry } from "@/server/sign-in-limit";

// The mails about someone's own account (#7204). None of them repeats the name
// on the account: anyone can sign up with another person's address, and would
// then choose part of the text that person gets from Clerq.

// One address gets three mails of a kind, and after that one every five
// minutes, whoever asks for them.
const MAIL_LIMIT = { burst: 3, intervalSeconds: 300 };

// Sent in the background and never awaited, for two reasons: a mail server that
// is slow or down must not hold up the page, and the time an answer takes must
// not show whether an address has an account.
function deliver(kind: string, mail: Mail): void {
  void (async () => {
    if ((await takeTry(getDb(), `mail:${kind}:${accountKey(mail.to)}`, MAIL_LIMIT)) > 0) return;
    await sendMail(mail);
  })().catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Clerq could not send the ${kind} mail: ${reason}`);
  });
}

const appUrl = (path: string) => `${mailConfig()?.appUrl ?? ""}${path}`;

// `authUrl` is Better Auth's own link. Ours opens a page with a button instead:
// mail scanners open every link, and that must not confirm anything.
export function sendVerificationMail(to: string, token: string, authUrl: string): void {
  const query = new URLSearchParams({ token });
  const redirect = safeRedirect(new URL(authUrl).searchParams.get("callbackURL"));
  if (redirect) query.set("redirect", redirect);
  deliver("verification", {
    to,
    subject: "Confirm your email address for Clerq",
    paragraphs: [
      "Confirm that this is your email address to use your Clerq account.",
      "The link works for one hour. If you did not create a Clerq account, you can ignore this mail.",
    ],
    action: { label: "Confirm my email address", url: appUrl(`/verify-email?${query}`) },
  });
}

export function sendPasswordResetMail(to: string, token: string): void {
  deliver("password", {
    to,
    subject: "Choose a new password for Clerq",
    paragraphs: [
      "Someone asked for a new password for your Clerq account.",
      "The link works once, for one hour. If it was not you, you can ignore this mail. Your password stays as it is.",
    ],
    action: {
      label: "Choose a new password",
      url: appUrl(`/reset-password?${new URLSearchParams({ token })}`),
    },
  });
}

// Someone signed up with an address that has an account already. The sign-up
// page doesn't say so; only the owner of the address is told.
export function sendExistingAccountMail(to: string): void {
  deliver("existing-account", {
    to,
    subject: "You already have a Clerq account",
    paragraphs: [
      "Someone just tried to create a Clerq account with this email address, but it already has one.",
      "If that was you, sign in with the password you have, or choose a new one with \"Forgot password?\" on the sign-in page.",
      "If it was not you, you can ignore this mail. Nothing has changed.",
    ],
    action: { label: "Sign in to Clerq", url: appUrl("/sign-in") },
  });
}
