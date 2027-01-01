import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  checkReleaseCommit,
  REQUIRED_JOBS,
} from "../scripts/check-release-commit.mjs";

// What our GitHub workflows run and with which rights, and which commits a
// version tag may release.

const read = (path: string) =>
  readFileSync(path, "utf8").replaceAll("\r\n", "\n");

const FOLDER = ".github/workflows/";
const workflows = readdirSync(FOLDER).filter((name) => /\.ya?ml$/.test(name));

/** The text of each job, by name. */
function jobsOf(workflow: string): Record<string, string> {
  const body = workflow.split(/^jobs:\n/m)[1]!;
  const parts = body.split(/^ {2}([\w-]+):\n/m).slice(1);
  const jobs: Record<string, string> = {};
  for (let i = 0; i < parts.length; i += 2) jobs[parts[i]!] = parts[i + 1]!;
  return jobs;
}

describe.each(workflows)("%s", (name) => {
  const text = read(FOLDER + name);

  it("pins every action to a commit, with its version", () => {
    const actions = [...text.matchAll(/^\s*(?:- )?uses:\s*(.+)$/gm)];
    expect(actions.length).toBeGreaterThan(0);
    for (const [, action] of actions) {
      expect(action).toMatch(/^[\w./-]+@[0-9a-f]{40} # v?\d+\.\d+\.\d+$/);
    }
  });

  it("pins every image to a digest", () => {
    const images = [
      ...text.matchAll(/^ *image: *(\S.*)$/gm),
      ...text.matchAll(/(eclipse-temurin:\S+)/g),
    ];
    for (const [, image] of images) {
      expect(image).toMatch(/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    }
    expect(text.match(/docker run/g)?.length ?? 0).toBe(
      text.match(/eclipse-temurin:/g)?.length ?? 0,
    );
  });

  it("declares its rights and keeps the token out of the checkout", () => {
    expect(text).toMatch(/^permissions:/m);
    expect(text.match(/persist-credentials: false/g)?.length).toBe(
      text.match(/actions\/checkout@/g)?.length,
    );
  });
});

describe("the release workflow", () => {
  const text = read(FOLDER + "release.yml");
  const jobs = jobsOf(text);

  it("gives no rights by default", () => {
    expect(text).toMatch(/^permissions: \{\}$/m);
  });

  it("lets every job wait for the commit check", () => {
    expect(jobs.check).toContain("node scripts/check-release-commit.mjs");
    const others = Object.keys(jobs).filter((name) => name !== "check");
    expect(others.sort()).toEqual(["deploy", "github-release", "image"]);
    for (const name of others) {
      expect(jobs[name]).toMatch(/^ {4}needs: (check|\[check, image\])$/m);
      expect(jobs[name]).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    }
  });

  it("asks for jobs that CI has", () => {
    expect(Object.keys(jobsOf(read(FOLDER + "ci.yml")))).toEqual(
      expect.arrayContaining(REQUIRED_JOBS),
    );
  });
});

it("builds every stage on the same pinned Node image", () => {
  const bases = [...read("Dockerfile").matchAll(/^FROM (node:\S+)/gm)].map(
    (match) => match[1],
  );
  expect(bases).toHaveLength(2);
  expect(new Set(bases).size).toBe(1);
  expect(bases[0]).toMatch(/^node:[\w.-]+@sha256:[0-9a-f]{64}$/);
});

describe("checkReleaseCommit", () => {
  const sha = "a".repeat(40);
  type Conclusions = Record<string, string | null>;
  const green: Conclusions = { gate: "success", seed: "success", e2e: "success" };

  /** GitHub's answers: one entry of `rounds` per look at CI, null = no run. */
  function github(
    rounds: (Conclusions | null)[],
    { compare = "identical", status = "in_progress" } = {},
  ) {
    const waits = { count: 0 };
    let round = -1;
    const api = async (path: string) => {
      if (path === `compare/main...${sha}`) return { status: compare };
      if (path.startsWith("actions/workflows/ci.yml/runs?")) {
        const query = new URLSearchParams(path.split("?")[1]);
        expect(Object.fromEntries(query)).toEqual({
          head_sha: sha,
          event: "push",
          branch: "main",
        });
        round++;
        return {
          workflow_runs: rounds[Math.min(round, rounds.length - 1)]
            ? [
                { id: 1, run_number: 1, status: "completed" },
                { id: 2, run_number: 2, status },
              ]
            : [],
        };
      }
      // The newest run counts, not the older one.
      expect(path).toBe("actions/runs/2/jobs?filter=latest&per_page=100");
      const jobs = rounds[Math.min(round, rounds.length - 1)]!;
      return {
        jobs: Object.entries(jobs).map(([name, conclusion]) => ({
          name,
          conclusion,
        })),
      };
    };
    const run = () =>
      checkReleaseCommit({
        sha,
        api,
        wait: async () => waits.count++,
        tries: 5,
        log: () => {},
      });
    return { run, waits };
  }

  it.each(["identical", "behind"])("accepts a green commit (%s)", async (compare) => {
    const { run, waits } = github([green], { compare });
    await expect(run()).resolves.toBeUndefined();
    expect(waits.count).toBe(0);
  });

  it.each(["ahead", "diverged"])("refuses a commit that isn't on main (%s)", async (compare) => {
    await expect(github([green], { compare }).run()).rejects.toThrow("is not on main");
  });

  it("waits for a run that hasn't started or finished", async () => {
    const { run, waits } = github([null, {}, { ...green, e2e: null }, green]);
    await expect(run()).resolves.toBeUndefined();
    expect(waits.count).toBe(3);
  });

  it.each(["failure", "cancelled", "skipped", "timed_out"])("refuses a job that ended as %s", async (result) => {
    await expect(github([{ ...green, seed: result }]).run()).rejects.toThrow(`seed: ${result}`);
  });

  it("doesn't count the e-invoice job", async () => {
    await expect(github([{ ...green, einvoice: "failure" }]).run()).resolves.toBeUndefined();
  });

  it("refuses a finished run that misses a job", async () => {
    const { run } = github([{ gate: "success", seed: "success" }], { status: "completed" });
    await expect(run()).rejects.toThrow("no result for every job");
  });

  it("gives up when CI never finishes", async () => {
    await expect(github([null]).run()).rejects.toThrow("did not finish in time");
  });
});
