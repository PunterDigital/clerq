import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { describe as describeError, logError } from "./log-error";

// What the server log keeps of an error, and what it leaves out (#7261).

function postgresError() {
  return Object.assign(new Error('invalid input syntax for type uuid: "private@client.example"'), {
    name: "error",
    code: "22P02",
    detail: "Key (email)=(private@client.example) already exists.",
    constraint: "invitation_email_idx",
    table: "invitation",
  });
}

const queryError = () =>
  new DrizzleQueryError(
    'insert into "invitation" ("token", "note") values ($1, $2)',
    ["tok_private", "line one\n    at private (secret.ts:1:1)\nlast private line"],
    postgresError(),
  );

describe("describing an error", () => {
  it("keeps the statement, code, names and stack of a database error, not its values", () => {
    const text = describeError(queryError());
    expect(text).toContain('insert into "invitation" ("token", "note") values ($1, $2)');
    expect(text).toContain("code=22P02 constraint=invitation_email_idx table=invitation");
    expect(text).toMatch(/\n\s+at .*log-error\.test\.ts:\d+:\d+/);
    expect(text).not.toMatch(/private|params|tok_/);
  });

  it("keeps the message of any other error, and of what caused it", () => {
    const text = describeError(
      new Error("PDF failed", { cause: new Error("connect ECONNREFUSED 10.0.0.5:5432") }),
    );
    expect(text).toContain("Error: PDF failed");
    expect(text).toContain("caused by Error: connect ECONNREFUSED 10.0.0.5:5432");
  });

  it("copes with things that aren't errors", () => {
    expect(describeError("private text")).toBe("string");
    expect(describeError(undefined)).toBe("undefined");
    expect(describeError(null)).toBe("object");
  });
});

describe("logging an error", () => {
  let lines: string[];
  beforeEach(() => {
    lines = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
  });
  afterEach(() => vi.restoreAllMocks());

  it("says where and for whom", () => {
    logError("tRPC invoices.get", new Error("Broken"), "user-1");
    expect(lines[0]).toMatch(/^tRPC invoices\.get failed \(user user-1\): Error: Broken\n/);
  });

  it("writes an error once, also when it was wrapped on the way", () => {
    const cause = postgresError();
    logError("MCP create_client", cause);
    logError("MCP tool", new Error("wrapped", { cause }));
    expect(lines).toHaveLength(1);
  });
});
