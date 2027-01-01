import { createHash, randomBytes } from "node:crypto";

import { and, desc, eq, gt, isNull, lt, or } from "drizzle-orm";

import { schema, type Db } from "@/db";
import { logAuthEvent } from "@/server/auth-log";
import type { ApiKeyPrincipal } from "@/server/trpc/init";

// Per-business API keys (the api_key table). A key is 32 random bytes behind a
// recognisable prefix, so a leaked one is easy to spot in logs and secret
// scanners. It is high-entropy, so a plain SHA-256 is the right store: a slow
// password hash buys nothing against 256 random bits and would cost a
// key-derivation on every API request.

export const API_KEY_PREFIX = "clq_";

// How many characters of the key the list shows ("clq_" plus 8).
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 8;

// last_used_at is written at most this often per key, so a busy script does
// not turn every read into a write.
const LAST_USED_RESOLUTION_MS = 60_000;

export type ApiKeyScope = "read" | "write";

export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

export function looksLikeApiKey(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX);
}

// The bearer token from an Authorization header, or null.
export function bearerToken(headers: Headers): string | null {
  const header = headers.get("authorization");
  const match = header?.match(/^Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : null;
}

export async function createApiKey(
  db: Db,
  input: {
    businessId: string;
    userId: string;
    name: string;
    scope: ApiKeyScope;
    // Left out: no end date.
    expiresAt?: Date;
  },
): Promise<{ id: string; key: string }> {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const [row] = await db
    .insert(schema.apiKey)
    .values({
      businessId: input.businessId,
      userId: input.userId,
      name: input.name,
      scope: input.scope,
      expiresAt: input.expiresAt,
      keyPrefix: key.slice(0, DISPLAY_PREFIX_LENGTH),
      keyHash: hashApiKey(key),
    })
    .returning({ id: schema.apiKey.id });
  return { id: row.id, key };
}

export type ApiKeySummary = {
  id: string;
  name: string;
  scope: ApiKeyScope;
  keyPrefix: string;
  createdBy: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  expired: boolean;
  revokedAt: Date | null;
};

// Every key of the business, newest first, ended and revoked ones included so
// the list shows what stopped working and when.
export async function listApiKeys(
  db: Db,
  businessId: string,
  now: Date = new Date(),
): Promise<ApiKeySummary[]> {
  const rows = await db
    .select({
      id: schema.apiKey.id,
      name: schema.apiKey.name,
      scope: schema.apiKey.scope,
      keyPrefix: schema.apiKey.keyPrefix,
      createdBy: schema.user.name,
      createdAt: schema.apiKey.createdAt,
      lastUsedAt: schema.apiKey.lastUsedAt,
      expiresAt: schema.apiKey.expiresAt,
      revokedAt: schema.apiKey.revokedAt,
    })
    .from(schema.apiKey)
    .innerJoin(schema.user, eq(schema.apiKey.userId, schema.user.id))
    .where(eq(schema.apiKey.businessId, businessId))
    .orderBy(desc(schema.apiKey.createdAt));
  return rows.map((row) => ({
    ...row,
    expired: row.expiresAt !== null && row.expiresAt <= now,
  }));
}

// Revokes a live key of the business. Null when there is no such live key
// (wrong id, another business's key, or already revoked).
export async function revokeApiKey(
  db: Db,
  businessId: string,
  keyId: string,
): Promise<{ id: string; name: string } | null> {
  const [revoked] = await db
    .update(schema.apiKey)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(schema.apiKey.id, keyId),
        eq(schema.apiKey.businessId, businessId),
        isNull(schema.apiKey.revokedAt),
      ),
    )
    .returning({ id: schema.apiKey.id, name: schema.apiKey.name });
  return revoked ?? null;
}

export type VerifiedApiKey = ApiKeyPrincipal & { userId: string; name: string };

// Resolves a presented key to its live row, or null for an unknown, ended or
// revoked key. Records the use (at most once a minute per key).
export async function verifyApiKey(
  db: Db,
  plaintext: string,
  now: Date = new Date(),
): Promise<VerifiedApiKey | null> {
  if (!looksLikeApiKey(plaintext)) return null;
  const [row] = await db
    .select({
      id: schema.apiKey.id,
      businessId: schema.apiKey.businessId,
      userId: schema.apiKey.userId,
      name: schema.apiKey.name,
      scope: schema.apiKey.scope,
    })
    .from(schema.apiKey)
    .where(
      and(
        eq(schema.apiKey.keyHash, hashApiKey(plaintext)),
        isNull(schema.apiKey.revokedAt),
        or(isNull(schema.apiKey.expiresAt), gt(schema.apiKey.expiresAt, now)),
      ),
    );
  if (!row) return null;

  await db
    .update(schema.apiKey)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(schema.apiKey.id, row.id),
        or(
          isNull(schema.apiKey.lastUsedAt),
          lt(
            schema.apiKey.lastUsedAt,
            new Date(now.getTime() - LAST_USED_RESOLUTION_MS),
          ),
        ),
      ),
    );
  return row;
}

// verifyApiKey for the key a request brought. A refused one leaves a line in
// the server log, with the part of it that the list in Settings shows (#7244).
export async function authenticateApiKey(
  db: Db,
  plaintext: string,
  headers: Headers,
): Promise<VerifiedApiKey | null> {
  const key = await verifyApiKey(db, plaintext);
  if (!key) {
    logAuthEvent(headers, "api_key", false, {
      // Any other text could be a password or a token sent by mistake.
      keyPrefix: looksLikeApiKey(plaintext)
        ? plaintext.slice(0, DISPLAY_PREFIX_LENGTH)
        : undefined,
    });
  }
  return key;
}
