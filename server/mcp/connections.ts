import { and, desc, eq, lt, notExists } from "drizzle-orm";

import { schema, type Db } from "@/db";
import { accessForScopes, type ConnectionAccess } from "@/lib/oauth-scopes";

// The AI apps someone has connected over OAuth, and how they disconnect one
// (#7251). Better Auth stores the tokens (db/mcp-schema.ts) but offers no way
// to list or withdraw them.

export type ConnectedApp = {
  clientId: string;
  // What the app called itself when it registered. Anyone can pick any name,
  // so the list shows where it sends people back to as well.
  name: string;
  hosts: string[];
  access: ConnectionAccess;
  connectedAt: Date;
};

type TokenRow = {
  accessTokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  scopes: string | null;
};

// Whether a token row still lets the app in: now, or by renewing. Better Auth
// stores a refresh token on every row, but only accepts it with offline_access.
function isLive(row: TokenRow, now: Date): boolean {
  if (row.accessTokenExpiresAt && row.accessTokenExpiresAt > now) return true;
  return Boolean(
    row.scopes?.split(" ").includes("offline_access") &&
      row.refreshTokenExpiresAt &&
      row.refreshTokenExpiresAt > now,
  );
}

function hostsOf(redirectUrls: string): string[] {
  const hosts = redirectUrls.split(",").flatMap((address) => {
    if (!URL.canParse(address)) return [];
    const url = new URL(address);
    if (!url.host) return [url.protocol];
    return [/^https?:$/.test(url.protocol) ? url.host : `${url.protocol}//${url.host}`];
  });
  return [...new Set(hosts)];
}

export async function listConnectedApps(
  db: Db,
  userId: string,
  now: Date = new Date(),
): Promise<ConnectedApp[]> {
  const { oauthAccessToken: token, oauthApplication: app, oauthConsent: consent } = schema;
  const rows = await db
    .select({
      clientId: token.clientId,
      name: app.name,
      redirectUrls: app.redirectUrls,
      scopes: token.scopes,
      accessTokenExpiresAt: token.accessTokenExpiresAt,
      refreshTokenExpiresAt: token.refreshTokenExpiresAt,
      createdAt: token.createdAt,
    })
    .from(token)
    .innerJoin(app, eq(app.clientId, token.clientId))
    .where(eq(token.userId, userId))
    .orderBy(desc(token.createdAt));
  // A token row is replaced at each renewal, so the approval says since when.
  const approvals = await db
    .select({ clientId: consent.clientId, createdAt: consent.createdAt })
    .from(consent)
    .where(eq(consent.userId, userId))
    .orderBy(consent.createdAt);
  const approvedAt = new Map(approvals.map((row) => [row.clientId, row.createdAt]));

  const apps = new Map<string, ConnectedApp>();
  for (const row of rows) {
    if (!isLive(row, now)) continue;
    const access = accessForScopes(row.scopes?.split(" ") ?? []);
    const seen = apps.get(row.clientId);
    if (seen) {
      // Connected twice with different access: show the wider one.
      if (access === "write") seen.access = "write";
      continue;
    }
    apps.set(row.clientId, {
      clientId: row.clientId,
      name: row.name,
      hosts: hostsOf(row.redirectUrls),
      access,
      connectedAt: approvedAt.get(row.clientId) ?? row.createdAt,
    });
  }
  return [...apps.values()].sort((a, b) => b.connectedAt.getTime() - a.connectedAt.getTime());
}

// Ends the app's access for this person at once: every request looks its token
// up. False when they had nothing connected under this id.
export async function disconnectApp(db: Db, userId: string, clientId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const tokens = await tx
      .delete(schema.oauthAccessToken)
      .where(
        and(
          eq(schema.oauthAccessToken.userId, userId),
          eq(schema.oauthAccessToken.clientId, clientId),
        ),
      )
      .returning({ id: schema.oauthAccessToken.id });
    await tx
      .delete(schema.oauthConsent)
      .where(
        and(eq(schema.oauthConsent.userId, userId), eq(schema.oauthConsent.clientId, clientId)),
      );
    // Restarts the time removeUnusedApps() gives it, so it can connect again.
    await tx
      .update(schema.oauthApplication)
      .set({ updatedAt: new Date() })
      .where(eq(schema.oauthApplication.clientId, clientId));
    return tokens.length > 0;
  });
}

const UNUSED_APP_DAYS = 30;

// An app registers itself before anybody approves it, and many never get that
// far (#7213). One that nobody has connected for a month is removed; if it does
// come back, it registers again.
export async function removeUnusedApps(db: Db, now: Date = new Date()): Promise<void> {
  const { oauthAccessToken: token, oauthApplication: app, oauthConsent: consent } = schema;
  const before = new Date(now.getTime() - UNUSED_APP_DAYS * 86_400_000);
  await db
    .delete(app)
    .where(
      and(
        lt(app.updatedAt, before),
        notExists(db.select({ id: token.id }).from(token).where(eq(token.clientId, app.clientId))),
        notExists(
          db.select({ id: consent.id }).from(consent).where(eq(consent.clientId, app.clientId)),
        ),
      ),
    );
}

// Better Auth 1.6 hands out a new refresh token but leaves the old one working.
// Called after a renewal: removes the row that was used. False when it was gone
// already, because the app was disconnected in the meantime or two requests used
// the same refresh token; the new tokens are removed then, and only one renewal
// counts.
export async function retireRefreshToken(
  db: Db,
  used: string,
  issuedAccessToken: string,
): Promise<boolean> {
  const { oauthAccessToken: token } = schema;
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(token)
      .where(eq(token.refreshToken, used))
      .returning({ id: token.id });
    if (removed.length > 0) return true;
    await tx.delete(token).where(eq(token.accessToken, issuedAccessToken));
    return false;
  });
}
