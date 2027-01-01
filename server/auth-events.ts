import { isAPIError, type createAuthMiddleware } from "better-auth/api";

import { getDb } from "@/db";
import { logError } from "@/lib/log-error";
import { recordEvent, type AccountAction } from "@/modules/history/service";
import { logAuthEvent, type AuthEvent } from "@/server/auth-log";
import { actorFrom } from "@/server/history";

// What a finished request to Better Auth leaves behind: a line in the server log
// (#7244), and for a changed sign-in a row in the person's own history (#8761).

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

const EVENT_BY_PATH: Record<string, AuthEvent> = {
  "/sign-in/email": "sign_in",
  "/callback/:id": "sign_in",
  "/sign-up/email": "sign_up",
  "/change-password": "password_change",
  "/two-factor/verify-totp": "second_step",
  "/two-factor/verify-backup-code": "second_step",
  "/two-factor/disable": "second_step_off",
  "/oauth2/consent": "app_approval",
};

const HISTORY: Partial<Record<AuthEvent, AccountAction>> = {
  password_change: "account.password_changed",
  second_step_on: "account.second_step_on",
  second_step_off: "account.second_step_off",
};

export async function noteAuthEvent(ctx: HookContext): Promise<void> {
  const path = ctx.path ?? "";
  let event = EVENT_BY_PATH[path];
  if (!event) return;

  const { returned, newSession, session } = ctx.context;
  // Signed in already, so this code is the one that turns the second step on.
  if (event === "second_step" && session) {
    // Asked again while it is on: nothing changes.
    if (session.user.twoFactorEnabled) return;
    event = "second_step_on";
  }
  // Google's answer is always a redirect; only a session says that it worked.
  const isGoogle = path === "/callback/:id";
  const ok =
    (isGoogle ? Boolean(newSession) : !isAPIError(returned)) &&
    (event !== "app_approval" || ctx.body?.accept === true);

  const userId = newSession?.user.id ?? session?.user.id;
  const email: unknown = ctx.body?.email;
  logAuthEvent(ctx.headers, event, ok, {
    userId,
    email: !userId && typeof email === "string" ? email : undefined,
    via: isGoogle ? "google" : undefined,
    reason: isAPIError(returned) && !ok ? returned.body?.code : undefined,
  });
  const action = HISTORY[event];
  if (ok && userId && action) await recordAccountEvent(ctx.headers, userId, action);
}

// Better Auth has made the change already, in its own statements. So a row that
// can't be written is logged, and doesn't turn the answer into an error.
export async function recordAccountEvent(
  headers: Headers | undefined,
  userId: string,
  action: AccountAction,
): Promise<void> {
  try {
    await recordEvent(
      getDb(),
      actorFrom(headers ?? new Headers(), userId),
      { businessId: null, action },
      { targetUserId: userId },
    );
  } catch (error) {
    logError("Account history", error, userId);
  }
}
