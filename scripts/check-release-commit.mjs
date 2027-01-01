// Stops a release whose tag is not on a checked commit of main
// (.github/workflows/release.yml runs this before anything is built).
//
// Two conditions: the tagged commit is part of main, and the required jobs of
// its CI run on main are green. A tag often follows the merge at once, so a
// run that hasn't finished is waited for.
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// The checks main's branch protection asks for. `einvoice` is left out there
// too: it downloads from other sites and can fail because of them.
export const REQUIRED_JOBS = ["gate", "seed", "e2e"];

/**
 * @param {{
 *   sha: string,
 *   api: (path: string) => Promise<any>,
 *   wait?: () => Promise<unknown>,
 *   tries?: number,
 *   log?: (line: string) => void,
 * }} options `api` gets a path below /repos/<owner>/<repo>/.
 * @returns {Promise<void>} Throws when the commit may not be released.
 */
export async function checkReleaseCommit({
  sha,
  api,
  wait = () => sleep(20_000),
  tries = 120,
  log = console.log,
}) {
  // From main's side: "behind" is an older commit of main, "identical" its tip.
  const { status } = await api(`compare/main...${sha}`);
  if (status !== "behind" && status !== "identical") {
    throw new Error(`${sha} is not on main (${status}).`);
  }
  log(`${sha} is on main.`);

  for (let i = 0; i < tries; i++) {
    if (i > 0) await wait();

    const { workflow_runs: runs } = await api(
      `actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main`,
    );
    if (runs.length === 0) {
      log("No CI run on main for this commit yet.");
      continue;
    }

    const newest = runs.reduce((a, b) => (b.run_number > a.run_number ? b : a));
    const { jobs } = await api(
      `actions/runs/${newest.id}/jobs?filter=latest&per_page=100`,
    );
    const results = REQUIRED_JOBS.map((name) => {
      const job = jobs.find((j) => j.name === name);
      return { name, result: job?.conclusion ?? null };
    });

    const bad = results.filter((r) => r.result && r.result !== "success");
    if (bad.length > 0) {
      const list = bad.map((r) => `${r.name}: ${r.result}`).join(", ");
      throw new Error(`CI did not pass on ${sha} (${list}). ${newest.html_url}`);
    }
    if (results.every((r) => r.result === "success")) {
      log(`CI passed on ${sha}. ${newest.html_url}`);
      return;
    }
    // A finished run without one of the jobs will never get it.
    if (newest.status === "completed") {
      throw new Error(`CI run has no result for every job. ${newest.html_url}`);
    }
    log("CI is still running.");
  }
  throw new Error(`CI did not finish in time for ${sha}.`);
}

async function main() {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_TOKEN } =
    process.env;
  const api = async (path) => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(
        `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`,
        {
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${GITHUB_TOKEN}`,
          },
        },
      );
      if (response.ok) return response.json();
      if (response.status < 500 || attempt === 5) {
        throw new Error(`GitHub answered ${response.status} for ${path}`);
      }
      await sleep(attempt * 2_000);
    }
  };
  await checkReleaseCommit({ sha: GITHUB_SHA, api });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
