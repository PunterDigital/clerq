import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { createApiKey } from "@/server/api-keys";

import type { AppSession } from "./session";
import { createClerqCaller, mcpContextForUser } from "./mcp/caller";

// What the three ways in (web app, AI tools, API) answer and log when a
// procedure breaks (#7261).

const session = {
  user: { id: "u1", name: "U", email: "u@t.dev" },
  session: { id: "s1", userId: "u1" },
} as unknown as AppSession;
vi.mock("@/server/session", () => ({ getEffectiveSession: async () => session }));

const broken = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("@/modules/clients/service", async (original) => {
  const real = await original<typeof import("@/modules/clients/service")>();
  return {
    ...real,
    listClients: (...args: Parameters<typeof real.listClients>) => {
      if (broken.error) throw broken.error;
      return real.listClients(...args);
    },
  };
});

let pglite: PGlite;
let db: Db;
let businessId = "";

beforeAll(async () => {
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await db.insert(schema.user).values({ id: "u1", name: "U", email: "u@t.dev" });
  const [biz] = await db
    .insert(schema.business)
    .values({ name: "Biz", currency: "EUR" })
    .returning();
  businessId = biz.id;
  await db.insert(schema.businessMember).values({ businessId, userId: "u1", role: "owner" });
}, 60_000);

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

afterEach(() => {
  broken.error = null;
  vi.restoreAllMocks();
});

const SECRET = "connect ECONNREFUSED 10.0.0.5:5432";

describe("an unexpected error", () => {
  it("is logged by the web app's endpoint and answered in plain words", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    broken.error = new Error(SECRET);
    const { GET } = await import("@/app/api/trpc/[trpc]/route");
    const res = await GET(new Request("http://localhost/api/trpc/clients.list"));
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toContain("Something went wrong");
    expect(body).not.toContain("10.0.0.5");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/^tRPC clients\.list failed \(user u1\): .*10\.0\.0\.5/);
  });

  it("is logged once by the API and answered in plain words", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    broken.error = new Error(SECRET);
    const { key } = await createApiKey(db, { businessId, userId: "u1", name: "K", scope: "read" });
    const { GET } = await import("@/app/api/v1/clients/route");
    const res = await GET(
      new Request("http://localhost/api/v1/clients", {
        headers: { authorization: `Bearer ${key}` },
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("10.0.0.5");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/^API clients\.list failed \(user u1\): /);
  });

  it("is logged for the AI tools with the procedure and the user", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    broken.error = new Error(SECRET);
    await expect(
      createClerqCaller(mcpContextForUser("u1", new Headers())).clients.list(),
    ).rejects.toThrow();
    expect(log.mock.calls[0][0]).toMatch(/^MCP clients\.list failed \(user u1\): /);
  });

  it("isn't logged when it is one of our own refusals", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      createClerqCaller(mcpContextForUser("u1", new Headers())).clients.get({
        clientId: "00000000-0000-4000-8000-000000000000",
      }),
    ).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();
  });
});

describe("NUL characters", () => {
  const caller = () => createClerqCaller(mcpContextForUser("u1", new Headers()));

  it("are refused anywhere in the input", async () => {
    await expect(
      caller().clients.create({ name: "A\0B", contacts: [] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Text can't contain NUL characters" });
    await expect(
      caller().clients.create({ name: "A", contacts: [{ name: "x\0" }] } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("don't get in the way of other text", async () => {
    const made = await caller().clients.create({ name: "Zoë & Söhne\t\n", contacts: [] });
    expect(made.name).toContain("Zoë");
  });
});
