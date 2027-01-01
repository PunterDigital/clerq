import { PGlite } from "@electric-sql/pglite";
import { symmetricDecrypt } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";

import { getAuth } from "./auth";
import { encryptStoredGoogleTokens } from "./google-tokens";

let pglite: PGlite;
let db: Db;

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-google-tokens";
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await db.insert(schema.user).values({ id: "g", name: "G", email: "g@example.com" });
  await db.insert(schema.account).values([
    {
      id: "google",
      accountId: "1",
      providerId: "google",
      userId: "g",
      accessToken: "ya29.stored-before",
    },
    { id: "password", accountId: "g", providerId: "credential", userId: "g", password: "hash" },
  ]);
});

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

it("encrypts Google tokens that were stored before, once (#7233)", async () => {
  expect(await encryptStoredGoogleTokens()).toBe(1);
  const [row] = await db.select().from(schema.account).where(eq(schema.account.id, "google"));
  expect(row.accessToken).not.toContain("stored-before");
  const { secretConfig: key } = await getAuth().$context;
  expect(await symmetricDecrypt({ key, data: row.accessToken! })).toBe("ya29.stored-before");
  expect(row.refreshToken).toBeNull();

  expect(await encryptStoredGoogleTokens()).toBe(0);
});
