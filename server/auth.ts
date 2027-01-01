import { eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { mcp, twoFactor } from "better-auth/plugins";

import { getDb, schema } from "@/db";
import { isAllowedRedirectUri } from "@/lib/oauth-redirect";
import { CLERQ_SCOPES } from "@/lib/oauth-scopes";
import { isEmailVerificationRequired, isMailConfigured } from "@/lib/mail-config";
import {
  sendExistingAccountMail,
  sendPasswordResetMail,
  sendVerificationMail,
} from "@/server/account-mail";
import { noteAuthEvent, recordAccountEvent } from "@/server/auth-events";
import { logAuthEvent } from "@/server/auth-log";
import { retireRefreshToken } from "@/server/mcp/connections";
import {
  clearSignInTries,
  clientIpOptions,
  KNOWN_DEVICE_COOKIE,
  KNOWN_DEVICE_MAX_AGE,
  knownDeviceValue,
  signInKey,
  takeSignInTry,
} from "@/server/sign-in-limit";

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

// Better Auth's MCP authorize endpoint only shows the consent page when the
// request itself asks for it (prompt=consent). Without it, a signed-in user
// is sent straight back to the client's redirect URI with an authorization
// code - and anyone can register a client with any redirect URI. So one
// crafted link handed the attacker an MCP token for the victim's business
// (#5579). Every authorize request is treated as prompt=consent: the code
// only leaves through /oauth/consent, after the user clicks Authorize. The
// query is also what the plugin saves for the after-sign-in resume, so a
// signed-out user lands on the consent page too.
//
// The plugin's own check of a redirect address looks at the start of the text
// only, and joins the addresses with commas afterwards. "https://a.example/,
// javascript:..." passed it, and the consent page then ran that script on
// Clerq's origin (#7197). So addresses are checked here when an app registers,
// and again on authorize, for apps registered before this check existed.
function guardMcpOAuth(ctx: HookContext) {
  if (ctx.path === "/mcp/register") {
    if (isOversizedRegistration(ctx.body)) {
      throw new APIError("BAD_REQUEST", {
        error: "invalid_client_metadata",
        error_description: "This registration is larger than Clerq accepts.",
      });
    }
    const uris: unknown = ctx.body?.redirect_uris;
    if (Array.isArray(uris) && !uris.every(isAllowedRedirectUri)) {
      throw new APIError("BAD_REQUEST", {
        error: "invalid_redirect_uri",
        error_description:
          "Each redirect_uri must be https, http on localhost, or the scheme of a known desktop app, without commas.",
      });
    }
    return;
  }
  if (ctx.path !== "/mcp/authorize") return;
  const uri: unknown = ctx.query?.redirect_uri;
  if (uri !== undefined && !isAllowedRedirectUri(uri)) {
    throw new APIError("BAD_REQUEST", { message: "Invalid redirect URI" });
  }
  return { context: { query: { ...ctx.query, prompt: "consent" } } };
}

// Anyone can register an app, without an account, and what they send is stored.
// Real ones send a name and a few addresses (#7213).
function isOversizedRegistration(body: Record<string, unknown> | undefined): boolean {
  const { client_name: name, redirect_uris: uris } = body ?? {};
  return (
    JSON.stringify(body ?? {}).length > 20_000 ||
    (typeof name === "string" && name.length > 200) ||
    (Array.isArray(uris) &&
      (uris.length > 20 || uris.some((uri) => typeof uri === "string" && uri.length > 2_000)))
  );
}

// A refresh token works once (#7251). The plugin leaves the used one valid, so a
// copy of it would keep working next to the app's own.
async function retireUsedRefreshToken(ctx: HookContext) {
  if (ctx.path !== "/mcp/token") return;
  const body: Record<string, unknown> =
    ctx.body instanceof FormData ? Object.fromEntries(ctx.body) : (ctx.body ?? {});
  const issued = (ctx.context.returned as { access_token?: unknown } | undefined)?.access_token;
  // No access token: the plugin refused the request.
  if (body.grant_type !== "refresh_token" || typeof issued !== "string") return;
  if (!(await retireRefreshToken(getDb(), String(body.refresh_token), issued))) {
    throw new APIError("UNAUTHORIZED", {
      error: "invalid_grant",
      error_description: "invalid refresh token",
    });
  }
}

const knownDeviceCookie = (ctx: HookContext) =>
  ctx.context.createAuthCookie(KNOWN_DEVICE_COOKIE, { maxAge: KNOWN_DEVICE_MAX_AGE });

async function signInKeyFor(ctx: HookContext, email: string) {
  return signInKey(
    email,
    await ctx.getSignedCookie(knownDeviceCookie(ctx).name, ctx.context.secret),
  );
}

// Everything a signed-in person has to give their password for.
const ASKS_FOR_PASSWORD = [
  "/change-password",
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/generate-backup-codes",
  "/two-factor/get-totp-uri",
];

// Whose password this request tries, or null when it tries none.
async function passwordTriedFor(ctx: HookContext): Promise<string | null> {
  if (ASKS_FOR_PASSWORD.includes(ctx.path ?? "")) {
    return (await getSessionFromCtx(ctx))?.user.email ?? null;
  }
  const email: unknown = ctx.body?.email;
  // Not text: Better Auth refuses it, and no password is checked.
  return ctx.path === "/sign-in/email" && typeof email === "string" ? email : null;
}

// A limit on password tries for each account, next to Better Auth's own limit
// for each IP address (#7263, server/sign-in-limit.ts). The current password on
// Settings -> Account counts too (#7209).
async function limitPasswordTries(ctx: HookContext) {
  const email = await passwordTriedFor(ctx);
  if (email === null) return;
  const wait = await takeSignInTry(getDb(), await signInKeyFor(ctx, email));
  if (wait === 0) return;
  logAuthEvent(ctx.headers, "sign_in", false, { email, reason: "TOO_MANY_SIGN_IN_TRIES" });
  throw new APIError(
    "TOO_MANY_REQUESTS",
    {
      code: "TOO_MANY_SIGN_IN_TRIES",
      message: `Too many tries for this account. Please try again in ${wait} ${wait === 1 ? "second" : "seconds"}.`,
    },
    { "Retry-After": String(wait) },
  );
}

async function rememberSignIn(ctx: HookContext) {
  if (ctx.path !== "/sign-in/email" && ctx.path !== "/change-password") return;
  const email = ctx.context.newSession?.user.email;
  if (!email) return; // wrong password
  const key = await signInKeyFor(ctx, email);
  await clearSignInTries(getDb(), key);
  if (key.startsWith("device:")) return;
  const cookie = knownDeviceCookie(ctx);
  await ctx.setSignedCookie(
    cookie.name,
    knownDeviceValue(email),
    ctx.context.secret,
    cookie.attributes,
  );
}

// Better Auth takes one hook for each moment. The parts are plain functions: a
// middleware that calls another middleware loses its answer and its cookies.
const beforeRequest = createAuthMiddleware(async (ctx) => {
  await limitPasswordTries(ctx);
  return guardMcpOAuth(ctx);
});

const afterRequest = createAuthMiddleware(async (ctx) => {
  await rememberSignIn(ctx);
  await retireUsedRefreshToken(ctx);
  await noteAuthEvent(ctx);
});

// The plugin accepts extra scopes on authorize, but announces only its own
// unless told, and its two metadata documents read that from different places:
// the protected resource from oidcConfig.metadata, the authorization server from
// a top-level `metadata` that its type leaves out (better-auth 1.6). Both are
// set, and server/auth-mcp-consent.test.ts checks both documents.
const announced = {
  scopes_supported: ["openid", "profile", "email", "offline_access", ...CLERQ_SCOPES],
};

const mcpOptions = {
  loginPage: "/sign-in",
  metadata: announced,
  oidcConfig: {
    loginPage: "/sign-in",
    // Where an authenticated user approves a connecting MCP client.
    consentPage: "/oauth/consent",
    // MCP clients (Claude, etc.) self-register dynamically.
    allowDynamicClientRegistration: true,
    // What an app may ask for besides who the user is (#7240).
    scopes: CLERQ_SCOPES,
    metadata: announced,
  },
};

// The plugin's hook finishes an app's connection that was waiting for a sign-in.
// When a second step follows the password, it found no session, yet threw the
// waiting connection away. So it runs only once there is a session (#7838).
function mcpAfterSignIn() {
  const plugin = mcp(mcpOptions);
  for (const hook of plugin.hooks.after) {
    hook.matcher = ((ctx: HookContext) => Boolean(ctx.context.newSession)) as () => true;
  }
  return plugin;
}

function createAuth() {
  const googleClientId = process.env.GOOGLE_CLIENT_ID;
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const verifyEmail = isEmailVerificationRequired();

  return betterAuth({
    database: drizzleAdapter(getDb(), { provider: "pg", schema }),
    emailAndPassword: {
      enabled: true,
      // Off unless the operator switched it on (#7204). Sign-up then answers the
      // same for an address that has an account, and nobody is signed in before
      // the address is confirmed. Sessions from before are ended in
      // server/session.ts.
      requireEmailVerification: verifyEmail,
      // A forgotten password (#7839): only when Clerq can send the link.
      sendResetPassword: isMailConfigured()
        ? async ({ user, token }) => sendPasswordResetMail(user.email, token)
        : undefined,
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: async ({ user }, request) => {
        // The link came by mail, so the address is confirmed as well.
        await getDb()
          .update(schema.user)
          .set({ emailVerified: true })
          .where(eq(schema.user.id, user.id));
        logAuthEvent(request?.headers, "password_reset", true, { userId: user.id });
        await recordAccountEvent(request?.headers, user.id, "account.password_reset");
      },
      onExistingUserSignUp: async ({ user }) => sendExistingAccountMail(user.email),
    },
    emailVerification: verifyEmail
      ? {
          // For accounts that exist already: signing in sends the mail.
          sendOnSignIn: true,
          sendVerificationEmail: async ({ user, token, url }) =>
            sendVerificationMail(user.email, token, url),
        }
      : undefined,
    // Clerq uses Google only to sign people in and never reads these tokens
    // back. server/google-tokens.ts encrypts the ones stored before (#7233).
    account: { encryptOAuthTokens: true },
    hooks: { before: beforeRequest, after: afterRequest },
    advanced: { ipAddress: clientIpOptions() },
    // On in production only, like the rest of Better Auth's limits per address.
    rateLimit: { customRules: { "/mcp/register": { window: 60, max: 10 } } },
    // Over HTTP this answers the whole token row, refresh token included, to
    // whoever holds an access token (#7251). withMcpAuth calls it in-process,
    // which this doesn't touch.
    disabledPaths: ["/mcp/get-session"],
    plugins: [
      // Has to come before mcp, see mcpAfterSignIn().
      twoFactor({ issuer: "Clerq" }),
      // Turns this instance into an OAuth 2.1 authorization server for the
      // MCP integration: discovery, dynamic client registration, the consent
      // screen, and bearer-token issue/validation all come from this plugin.
      // The MCP route (app/api/mcp) is the protected resource it guards.
      mcpAfterSignIn(),
    ],
    // Google SSO is strictly optional (ESC-3): self-hosting must never
    // require a third-party account. It exists only when both env values
    // are present.
    socialProviders:
      googleClientId && googleClientSecret
        ? {
            google: {
              clientId: googleClientId,
              clientSecret: googleClientSecret,
            },
          }
        : undefined,
  });
}

let auth: ReturnType<typeof createAuth> | undefined;

// Lazy on purpose: next build (and the Docker builder stage) imports route
// modules without a DATABASE_URL. The instance is created on first request
// and fails loud there if the env is missing.
export function getAuth() {
  auth ??= createAuth();
  return auth;
}

export function isGoogleSsoEnabled() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export type Session = ReturnType<typeof getAuth>["$Infer"]["Session"];
