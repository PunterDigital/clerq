import { and, eq, gt } from "drizzle-orm";

import { getDb, schema } from "@/db";
import { isAllowedRedirectUri } from "@/lib/oauth-redirect";
import { accessForScopes, type ConnectionAccess } from "@/lib/oauth-scopes";

// What the consent page shows about a pending MCP authorization (#5579).
// Everything comes from the database, never from the page's query string:
// the client name is what the client registered (anyone can register any
// name, so the page also shows where the code will be sent), and the
// redirect address and the scopes are the ones saved with this exact pending
// code, so the page can't promise less than the app gets (#7240).
export type ConsentRequest = {
  clientName: string;
  // Scheme and host, e.g. "https://claude.ai" or "cursor://anysphere.cursor-mcp".
  redirectTarget: string;
  access: ConnectionAccess;
  // Whether it also asks for the user's name and email address.
  sharesProfile: boolean;
  sharesEmail: boolean;
};

type PendingCode = {
  clientId?: unknown;
  redirectURI?: unknown;
  scope?: unknown;
  userId?: unknown;
  requireConsent?: unknown;
};

export async function getConsentRequest(
  consentCode: string,
  userId: string,
): Promise<ConsentRequest | null> {
  const db = getDb();
  const [row] = await db
    .select({ value: schema.verification.value })
    .from(schema.verification)
    .where(
      and(
        eq(schema.verification.identifier, consentCode),
        gt(schema.verification.expiresAt, new Date()),
      ),
    )
    .limit(1);
  if (!row) return null;

  let pending: PendingCode;
  try {
    pending = JSON.parse(row.value) as PendingCode;
  } catch {
    return null;
  }
  if (
    pending.requireConsent !== true ||
    pending.userId !== userId ||
    typeof pending.clientId !== "string" ||
    !isAllowedRedirectUri(pending.redirectURI)
  ) {
    return null;
  }

  const redirect = new URL(pending.redirectURI);
  const redirectTarget = redirect.host
    ? `${redirect.protocol}//${redirect.host}`
    : pending.redirectURI;
  const scopes = Array.isArray(pending.scope) ? pending.scope.map(String) : [];

  const [client] = await db
    .select({ name: schema.oauthApplication.name })
    .from(schema.oauthApplication)
    .where(eq(schema.oauthApplication.clientId, pending.clientId))
    .limit(1);
  if (!client) return null;

  return {
    clientName: client.name,
    redirectTarget,
    access: accessForScopes(scopes),
    sharesProfile: scopes.includes("profile"),
    sharesEmail: scopes.includes("email"),
  };
}
