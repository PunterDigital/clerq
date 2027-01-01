import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { startSmtpStub } from "@/e2e/smtp-stub";

import { getAuth } from "./auth";
import { getEffectiveSession } from "./session";

// #7204: the real Better Auth handler on PGlite, with a real mail connection to
// a stand-in server.

const BASE = "http://localhost:3000";
const PASSWORD = "correct horse battery";

let pglite: PGlite;
let db: Db;
let smtp: Awaited<ReturnType<typeof startSmtpStub>>;

beforeAll(async () => {
  smtp = await startSmtpStub();
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-email-verification");
  vi.stubEnv("BETTER_AUTH_URL", BASE);
  vi.stubEnv("SMTP_HOST", "127.0.0.1");
  vi.stubEnv("SMTP_PORT", String(smtp.port));
  vi.stubEnv("MAIL_FROM", "Clerq <clerq@example.com>");
  vi.stubEnv("CLERQ_REQUIRE_EMAIL_VERIFICATION", "1");
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
});

afterAll(async () => {
  setTestDb(undefined);
  vi.unstubAllEnvs();
  await smtp.close();
  await pglite.close();
});

beforeEach(() => {
  smtp.mails.length = 0;
});

function call(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return getAuth().handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin: BASE, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

const signUp = (email: string, extra = {}) =>
  call("/sign-up/email", { email, password: PASSWORD, name: "Click http://bad.example", ...extra });
const signIn = (email: string) => call("/sign-in/email", { email, password: PASSWORD });

const mailsTo = (email: string) => smtp.mails.filter((mail) => mail.to.includes(email));

async function nextMail(email: string, count = 1) {
  await vi.waitFor(() => expect(mailsTo(email)).toHaveLength(count), 5000);
  return mailsTo(email)[count - 1].text;
}

// Mail goes out in the background: give one that must not come time to arrive.
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

function linkIn(text: string): URL {
  return new URL(/http:\/\/localhost:3000\/verify-email\S*/.exec(text)![0]);
}

describe("with email verification on", () => {
  it("a new account gets in only after the link in the mail", async () => {
    const res = await signUp("new@example.com", { callbackURL: "/invite/abc" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ token: null });
    expect(res.headers.getSetCookie().join()).not.toContain("session_token");

    const text = await nextMail("new@example.com");
    expect(text).not.toContain("bad.example");
    const link = linkIn(text);
    expect(link.searchParams.get("redirect")).toBe("/invite/abc");

    const refused = await signIn("new@example.com");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" });

    const verified = await call(`/verify-email?token=${link.searchParams.get("token")}`);
    expect(verified.status).toBe(200);
    expect((await signIn("new@example.com")).status).toBe(200);
  });

  it("an address with an account gets the same answer, and its owner a mail", async () => {
    await db.insert(schema.user).values({
      id: "taken",
      name: "Taken",
      email: "taken@example.com",
      emailVerified: true,
    });
    const shape = async (res: Response) => {
      const body = (await res.json()) as { user: Record<string, unknown> };
      return { status: res.status, keys: Object.keys(body), user: Object.keys(body.user).sort() };
    };
    const taken = await shape(await signUp("taken@example.com"));
    expect(taken).toEqual(await shape(await signUp("free@example.com")));

    const text = await nextMail("taken@example.com");
    expect(text).toContain("You already have a Clerq account");
    expect(text).not.toContain("/verify-email");
  });

  it("an account from before is signed out, and asked at its next sign-in", async () => {
    await signUp("old@example.com");
    const token = linkIn(await nextMail("old@example.com")).searchParams.get("token");
    await call(`/verify-email?token=${token}`);
    const signedIn = await signIn("old@example.com");
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    expect((await getEffectiveSession(new Headers({ cookie })))?.user.email).toBe("old@example.com");

    // As it is for someone who signed up before this was switched on.
    await db
      .update(schema.user)
      .set({ emailVerified: false })
      .where(eq(schema.user.email, "old@example.com"));
    expect(await getEffectiveSession(new Headers({ cookie }))).toBeNull();
    expect((await signIn("old@example.com")).status).toBe(403);
    await nextMail("old@example.com", 2);
  });

  it("a wrong password sends nothing", async () => {
    await signUp("guess@example.com");
    await nextMail("guess@example.com");
    await call("/sign-in/email", { email: "guess@example.com", password: "wrong password" });
    await settle();
    expect(mailsTo("guess@example.com")).toHaveLength(1);
  });

  it("one address gets a few mails, not one for each request", async () => {
    for (let i = 0; i < 6; i += 1) expect((await signUp("busy@example.com")).status).toBe(200);
    await settle();
    // The verification mail, and three times "you already have an account".
    expect(mailsTo("busy@example.com")).toHaveLength(4);
  });

  it("a link that was changed confirms nothing", async () => {
    await signUp("tamper@example.com");
    const token = linkIn(await nextMail("tamper@example.com")).searchParams.get("token")!;
    expect((await call(`/verify-email?token=${token.slice(0, -4)}AAAA`)).status).toBe(401);
    expect((await signIn("tamper@example.com")).status).toBe(403);
  });
});
