import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { mcp } from "better-auth/plugins";

import { getDb, schema } from "@/db";
import { isAllowedRedirectUri } from "@/lib/oauth-redirect";
import { CLERQ_SCOPES } from "@/lib/oauth-scopes";
import { retireRefreshToken } from "@/server/mcp/connections";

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
export const guardMcpOAuth = createAuthMiddleware(async (ctx) => {
  if (ctx.path === "/mcp/register") {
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
});

// A refresh token works once (#7251). The plugin leaves the used one valid, so a
// copy of it would keep working next to the app's own.
export const retireUsedRefreshToken = createAuthMiddleware(async (ctx) => {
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

function createAuth() {
  const googleClientId = process.env.GOOGLE_CLIENT_ID;
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;

  return betterAuth({
    database: drizzleAdapter(getDb(), { provider: "pg", schema }),
    emailAndPassword: {
      enabled: true,
    },
    hooks: { before: guardMcpOAuth, after: retireUsedRefreshToken },
    // Over HTTP this answers the whole token row, refresh token included, to
    // whoever holds an access token (#7251). withMcpAuth calls it in-process,
    // which this doesn't touch.
    disabledPaths: ["/mcp/get-session"],
    plugins: [
      // Turns this instance into an OAuth 2.1 authorization server for the
      // MCP integration: discovery, dynamic client registration, the consent
      // screen, and bearer-token issue/validation all come from this plugin.
      // The MCP route (app/api/mcp) is the protected resource it guards.
      mcp(mcpOptions),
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
