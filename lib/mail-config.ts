// Outgoing mail is optional (#7204): without these settings Clerq sends none,
// and everything that needs it stays hidden.

export type MailConfig = {
  host: string;
  port: number;
  user: string | null;
  password: string | null;
  from: string;
  // Origin for the links in a mail. Always the configured address, never the
  // one a request came in on: a request can name any host.
  appUrl: string;
};

type MailEnv = Record<string, string | undefined>;

export function mailConfig(env: MailEnv = process.env): MailConfig | null {
  const host = env.SMTP_HOST?.trim();
  const from = env.MAIL_FROM?.trim();
  const url = env.BETTER_AUTH_URL?.trim();
  if (!host || !from || !url || !URL.canParse(url)) return null;
  return {
    host,
    port: Number(env.SMTP_PORT?.trim()) || 587,
    user: env.SMTP_USER?.trim() || null,
    password: env.SMTP_PASSWORD || null,
    from,
    appUrl: new URL(url).origin,
  };
}

export function isMailConfigured(): boolean {
  return mailConfig() !== null;
}

function verificationSwitchedOn(env: MailEnv): boolean {
  return ["1", "true"].includes(env.CLERQ_REQUIRE_EMAIL_VERIFICATION?.trim().toLowerCase() ?? "");
}

// Whether an address must be confirmed before its account can be used. Needs
// mail as well: without it nobody could confirm, and everyone would be locked
// out. mailWarning() says so at startup.
export function isEmailVerificationRequired(env: MailEnv = process.env): boolean {
  return verificationSwitchedOn(env) && mailConfig(env) !== null;
}

// What is wrong with the mail settings, or null. Logged once at startup.
export function mailWarning(env: MailEnv): string | null {
  if (mailConfig(env)) return null;
  const needed = "SMTP_HOST, MAIL_FROM and BETTER_AUTH_URL";
  if (verificationSwitchedOn(env)) {
    return `CLERQ_REQUIRE_EMAIL_VERIFICATION is on, but has no effect: sending mail needs ${needed}.`;
  }
  return env.SMTP_HOST?.trim() || env.MAIL_FROM?.trim()
    ? `Clerq sends no mail yet: that needs ${needed}.`
    : null;
}
