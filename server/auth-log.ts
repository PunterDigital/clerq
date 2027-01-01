import { getIp } from "better-auth/api";

import { accountKey, clientIpOptions } from "@/server/sign-in-limit";

// One line of JSON in the server log for each sign-in, refused key and the like
// (#7244), so an operator can see who tried what, and from where. Never a
// password, a code, a token or a whole key. An address is only there as its
// SHA-256 hash, the one server/sign-in-limit.ts uses too.

export type AuthEvent =
  | "sign_in"
  | "second_step"
  | "sign_up"
  | "password_change"
  | "password_reset"
  | "second_step_on"
  | "second_step_off"
  | "app_approval"
  | "api_key"
  | "cron_token";

type Details = {
  userId?: string;
  email?: string;
  // How they signed in, when that was not with a password.
  via?: string;
  // Why it was refused: one of the fixed codes of Better Auth or Clerq.
  reason?: string;
  keyPrefix?: string;
};

export function logAuthEvent(
  headers: Headers | undefined,
  event: AuthEvent,
  ok: boolean,
  { email, ...details }: Details = {},
): void {
  const ip = headers ? getIp(headers, { advanced: { ipAddress: clientIpOptions() } }) : null;
  console.info(
    JSON.stringify({
      log: "auth",
      at: new Date().toISOString(),
      event,
      ok,
      ...details,
      ...(email === undefined ? {} : { emailHash: accountKey(email) }),
      ip,
    }),
  );
}
