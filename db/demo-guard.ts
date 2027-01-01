// The demo seeds make an account whose password is in this repository, and the
// checks in scripts/ leave test records behind. Neither belongs in a database
// people use, so they stop unless it runs on this machine or the operator says
// it is a demo one (#7226).

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function demoDatabaseProblem(env: Record<string, string | undefined>): string | null {
  if (env.CLERQ_ALLOW_DEMO_SEED === "1") return null;
  let host: string;
  try {
    const url = new URL(env.DATABASE_URL ?? "");
    // node-postgres lets ?host= replace the address in front of it.
    host = url.searchParams.get("host") ?? url.hostname;
  } catch {
    return "DATABASE_URL is missing or not an address.";
  }
  // A path is a socket on this machine.
  if (LOCAL_HOSTS.has(host) || host.startsWith("/")) return null;
  return (
    `The database is on ${host || "an unnamed host"}, not on this machine, and this writes demo ` +
    "data to it. If that is a demo or test database, set CLERQ_ALLOW_DEMO_SEED=1 and try again."
  );
}

export function assertDemoDatabase(): void {
  const problem = demoDatabaseProblem(process.env);
  if (problem) throw new Error(problem);
}
