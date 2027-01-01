import { eq, isNotNull, or } from "drizzle-orm";
import { symmetricEncrypt } from "better-auth/crypto";

import { getDb, schema } from "@/db";
import { getAuth } from "@/server/auth";

// Better Auth encrypts the tokens Google hands out from now on
// (account.encryptOAuthTokens, #7233). This does the same once for those that
// were stored before. Runs at every start, and finds nothing after the first.

// What Better Auth itself takes for an encrypted value (oauth2/utils).
const isEncrypted = (value: string) =>
  value.startsWith("$ba$") || (value.length % 2 === 0 && /^[0-9a-f]+$/i.test(value));

export async function encryptStoredGoogleTokens(): Promise<number> {
  const db = getDb();
  const { account } = schema;
  const rows = await db
    .select({ id: account.id, access: account.accessToken, refresh: account.refreshToken })
    .from(account)
    .where(or(isNotNull(account.accessToken), isNotNull(account.refreshToken)));
  const open = rows.filter((row) =>
    [row.access, row.refresh].some((value) => value && !isEncrypted(value)),
  );
  if (open.length === 0) return 0;

  const { secretConfig: key } = await getAuth().$context;
  const encrypt = async (data: string | null) =>
    data && !isEncrypted(data) ? symmetricEncrypt({ key, data }) : data;
  for (const row of open) {
    await db
      .update(account)
      .set({ accessToken: await encrypt(row.access), refreshToken: await encrypt(row.refresh) })
      .where(eq(account.id, row.id));
  }
  return open.length;
}
