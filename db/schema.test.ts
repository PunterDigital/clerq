import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import * as schema from "./schema";

// The tenancy rule: everything is scoped by business_id.
// This test makes the convention structural - any new domain table added
// to the schema without a business_id column fails the gate.
//
// Exemptions are instance-level infrastructure, not business data:
// - business is the tenancy root itself
// - user/session/account/verification/two_factor are Better Auth's tables; users
//   reach business data only through business_member, which is scoped
// - oauth_* are the Better Auth MCP plugin's OAuth tables; an access token
//   carries a user_id, and that user reaches business data only through the
//   business-scoped procedures, never directly
// - instance_settings is self-hosted deployment config (e.g. update-check
//   preference), a singleton with no business at all to scope it to
// - platform_admin/user_suspension are platform-level infrastructure keyed by
//   user_id, not business data (business_suspension is keyed by business_id,
//   so it already satisfies the rule without an exemption)
// - impersonation is the platform admins' support audit log, keyed by the
//   admin and the user they viewed as, not by any business
// - fx_rate is a cache of public ECB reference rates (#5689), the same for
//   every business
// - sign_in_limit counts password tries before anyone is signed in (#7263), so
//   there is no business yet
// - telemetry_install counts other Clerq installs (#8161) and holds nothing
//   about a business
const exemptTables = [
  "business",
  "user",
  "session",
  "account",
  "verification",
  "two_factor",
  "oauth_application",
  "oauth_access_token",
  "oauth_consent",
  "instance_settings",
  "platform_admin",
  "user_suspension",
  "impersonation",
  "fx_rate",
  "sign_in_limit",
  "telemetry_install",
];

const tables = Object.values(schema).filter((value) => is(value, PgTable));

describe("schema tenancy convention", () => {
  it("sees the schema tables (guards against the filter going stale)", () => {
    expect(tables.length).toBeGreaterThanOrEqual(3);
  });

  it("scopes every domain table by business_id", () => {
    for (const table of tables) {
      const name = getTableName(table);
      if (exemptTables.includes(name)) {
        continue;
      }
      const columnNames = Object.values(getTableColumns(table)).map(
        (column) => column.name,
      );
      expect(columnNames, `table "${name}" must carry business_id`).toContain(
        "business_id",
      );
    }
  });
});
