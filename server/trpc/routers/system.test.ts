import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import type { Session } from "@/server/auth";
import { getUpdateChecksEnabled, setUpdateChecksEnabled } from "@/server/updates";

import { createCallerFactory } from "../init";
import { appRouter } from "./_app";

// Who may turn update checks off for the whole instance (#7311).

const createCaller = createCallerFactory(appRouter);
const as = (id: string) =>
  createCaller({
    headers: new Headers(),
    session: { user: { id }, session: {} } as unknown as Session,
  });

let pglite: PGlite;
let db: Db;

beforeAll(async () => {
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await db
    .insert(schema.user)
    .values(["owner", "member", "admin"].map((id) => ({ id, name: id, email: `${id}@t.dev` })));
  const [biz] = await db
    .insert(schema.business)
    .values({ name: "Biz", currency: "EUR" })
    .returning();
  await db.insert(schema.businessMember).values([
    { businessId: biz.id, userId: "owner", role: "owner" },
    { businessId: biz.id, userId: "member", role: "member" },
  ]);
}, 60_000);

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

beforeEach(async () => {
  await db.delete(schema.platformAdmin);
  await setUpdateChecksEnabled(true);
});

describe("update checks of the instance", () => {
  it("are the platform admin's once there is one", async () => {
    await db.insert(schema.platformAdmin).values({ userId: "admin" });
    await expect(
      as("owner").system.setUpdateChecksEnabledByBusiness({ enabled: false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      as("owner").system.setUpdateChecksEnabled({ enabled: false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(as("owner").system.settings()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await as("owner").system.businessSettings()).toBeNull();
    expect(await getUpdateChecksEnabled()).toBe(true);

    await as("admin").system.setUpdateChecksEnabled({ enabled: false });
    expect(await getUpdateChecksEnabled()).toBe(false);
  });

  it("stay with the business owner on an instance without one", async () => {
    expect((await as("owner").system.businessSettings())?.updateChecksEnabled).toBe(true);
    await as("owner").system.setUpdateChecksEnabledByBusiness({ enabled: false });
    expect(await getUpdateChecksEnabled()).toBe(false);
    await expect(
      as("member").system.setUpdateChecksEnabledByBusiness({ enabled: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
