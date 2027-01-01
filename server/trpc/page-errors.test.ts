import { afterEach, describe, expect, it, vi } from "vitest";

// What a page gets, and what the log holds, when a procedure it calls breaks
// (#7261).
const broken = vi.hoisted(() => ({ error: null as unknown }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/server/request-scope", () => ({
  getRequestSession: async () => {
    if (broken.error) throw broken.error;
    return null;
  },
  requestAuthLoaders: {},
}));

import { caller } from "./server";

afterEach(() => {
  broken.error = null;
  vi.restoreAllMocks();
});

describe("a page's call", () => {
  it("gets a plain error, and the log no values", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    broken.error = Object.assign(new Error("Failed query: select 1\nparams: jane@example.com"), {
      name: "DrizzleQueryError",
    });
    const error = await caller.business.current().catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Something went wrong" });
    expect((error as Error).cause).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/^page business\.current failed/);
    expect(log.mock.calls[0][0]).not.toContain("jane@example.com");
  });

  it("passes on our own refusals and Next.js's signals unchanged", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(caller.business.current()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const signal = Object.assign(new Error("dynamic"), { digest: "DYNAMIC_SERVER_USAGE" });
    broken.error = signal;
    await expect(caller.business.current()).rejects.toBe(signal);
    expect(log).not.toHaveBeenCalled();
  });
});
