import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { demoDatabaseProblem } from "./demo-guard";

const at = (DATABASE_URL: string, CLERQ_ALLOW_DEMO_SEED?: string) =>
  demoDatabaseProblem({ DATABASE_URL, CLERQ_ALLOW_DEMO_SEED });

describe("demo data guard (#7226)", () => {
  it("lets a database on this machine through", () => {
    for (const host of ["localhost:5432", "127.0.0.1", "[::1]:5432"]) {
      expect(at(`postgresql://u:p@${host}/clerq`)).toBeNull();
    }
    expect(at("postgresql://u:p@localhost/clerq?host=/var/run/postgresql")).toBeNull();
  });

  it("stops for any other database, and names only its host", () => {
    for (const url of [
      "postgresql://u:hunter2@db.example.com:5432/clerq",
      "postgresql://u:hunter2@postgres:5432/clerq",
      "postgresql://u:hunter2@localhost.example.com/clerq",
      "postgresql://u:hunter2@localhost/clerq?host=db.example.com",
    ]) {
      expect(at(url)).toContain("CLERQ_ALLOW_DEMO_SEED=1");
      expect(at(url)).not.toContain("hunter2");
    }
    expect(demoDatabaseProblem({})).toBeTruthy();
  });

  it("goes ahead when the operator says so, with exactly 1", () => {
    const url = "postgresql://u:p@db.example.com/clerq";
    expect(at(url, "1")).toBeNull();
    expect(at(url, "0")).toBeTruthy();
    expect(at(url, "")).toBeTruthy();
  });

  it.each([
    "db/seed.ts",
    "db/seed-acme.ts",
    "db/seed-screenshots.ts",
    "scripts/check-numbering-concurrency.ts",
    "scripts/check-billing-concurrency.ts",
  ])("is the first thing %s does", (file) => {
    expect(readFileSync(file, "utf8")).toMatch(
      /async function main\(\) \{\r?\n {2}assertDemoDatabase\(\);/,
    );
  });
});
