import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { startSmtpStub } from "@/e2e/smtp-stub";
import { listAccountEvents } from "@/modules/history/service";

import { getAuth } from "./auth";

// #7839: the real Better Auth handler on PGlite, with mail configured and email
// verification off.

const BASE = "http://localhost:3000";
const EMAIL = "forgetful@example.com";

let pglite: PGlite;
let db: Db;
let smtp: Awaited<ReturnType<typeof startSmtpStub>>;

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return getAuth().handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

const signIn = (password: string) => post("/sign-in/email", { email: EMAIL, password });

async function askForLink(mails: number, headers?: Record<string, string>) {
  const res = await post("/request-password-reset", { email: EMAIL }, headers);
  expect(res.status).toBe(200);
  await vi.waitFor(() => expect(smtp.mails).toHaveLength(mails), 5000);
  const link = new URL(/https?:\/\/\S*\/reset-password\S*/.exec(smtp.mails[mails - 1].text)![0]);
  return { link, token: link.searchParams.get("token")!, answer: await res.json() };
}

beforeAll(async () => {
  smtp = await startSmtpStub();
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-password-reset");
  vi.stubEnv("BETTER_AUTH_URL", BASE);
  vi.stubEnv("SMTP_HOST", "127.0.0.1");
  vi.stubEnv("SMTP_PORT", String(smtp.port));
  vi.stubEnv("MAIL_FROM", "clerq@example.com");
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await post("/sign-up/email", { email: EMAIL, password: "the old password", name: "F" });
});

afterAll(async () => {
  setTestDb(undefined);
  vi.unstubAllEnvs();
  await smtp.close();
  await pglite.close();
});

describe("a forgotten password", () => {
  it("is replaced with a link that works once, and every session ends", async () => {
    expect((await signIn("the old password")).status).toBe(200);
    expect((await db.select().from(schema.session)).length).toBeGreaterThan(0);

    const { token } = await askForLink(1);
    expect((await post("/reset-password", { token, newPassword: "short" })).status).toBe(400);
    expect((await post("/reset-password", { token, newPassword: "the new password" })).status).toBe(
      200,
    );
    expect(await db.select().from(schema.session)).toEqual([]);
    const [{ id }] = await db.select().from(schema.user).where(eq(schema.user.email, EMAIL));
    expect((await listAccountEvents(db, id, { page: 1, pageSize: 10 })).items).toMatchObject([
      { what: "Password changed with a link by mail" },
    ]);
    expect((await signIn("the old password")).status).toBe(401);
    expect((await signIn("the new password")).status).toBe(200);
    const [user] = await db.select().from(schema.user).where(eq(schema.user.email, EMAIL));
    expect(user.emailVerified).toBe(true);

    const again = await post("/reset-password", { token, newPassword: "another password" });
    expect(again.status).toBe(400);
    expect((await signIn("the new password")).status).toBe(200);
  });

  it("the link leads to the configured address, whatever host the request names", async () => {
    const { link } = await askForLink(2, { host: "bad.example", "x-forwarded-host": "bad.example" });
    expect(link.origin).toBe(BASE);
  });

  it("an old link does nothing", async () => {
    const { token } = await askForLink(3);
    await db.update(schema.verification).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await post("/reset-password", { token, newPassword: "a late password" })).status).toBe(
      400,
    );
  });

  it("an address without an account gets the same answer, and no mail", async () => {
    const before = smtp.mails.length;
    const unknown = await post("/request-password-reset", { email: "nobody@example.com" });
    const known = await post("/request-password-reset", { email: EMAIL });
    expect(unknown.status).toBe(known.status);
    expect(await unknown.json()).toEqual(await known.json());
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The known address is at its limit by now (three mails at once).
    expect(smtp.mails).toHaveLength(before);
  });
});
