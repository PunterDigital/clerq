// Writes an unexpected error to the server log (#7261): what failed, where and
// for whom, but not the values involved. A database error's text holds them
// (Drizzle's "params:" line, Postgres's 'invalid input ...: "value"' and its
// detail), so for those only the statement, the SQLSTATE and the names of the
// constraint, table and column are kept.

type ErrorFields = {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  code?: unknown;
  constraint?: unknown;
  table?: unknown;
  column?: unknown;
  cause?: unknown;
};

const MAX_DEPTH = 5;
const logged = new WeakSet<object>();

// where: what was running, like "tRPC invoices.get". An error that passes
// through two handlers is written once, by the first.
export function logError(where: string, error: unknown, userId?: string): void {
  const source = deepest(error);
  if (typeof source === "object" && source !== null) {
    if (logged.has(source)) return;
    logged.add(source);
  }
  console.error(`${where} failed${userId ? ` (user ${userId})` : ""}: ${describe(error)}`);
}

function deepest(error: unknown): unknown {
  let source = error;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const cause = (source as ErrorFields | null)?.cause;
    if (typeof cause !== "object" || cause === null) break;
    source = cause;
  }
  return source;
}

export function describe(error: unknown, depth = 0): string {
  if (typeof error !== "object" || error === null) return typeof error;
  const { name, message, stack, code, constraint, table, column, cause } = error as ErrorFields;
  const text = typeof message === "string" ? message : "";

  const facts = Object.entries({ code, constraint, table, column })
    .filter(([, value]) => typeof value === "string" && value !== "")
    .map(([key, value]) => `${key}=${value}`);
  const head = [typeof name === "string" ? name : "Error", ...facts].join(" ");
  const shown = withoutValues(error as ErrorFields, text);

  const parts = [shown ? `${head}: ${shown}` : head];
  // The stack starts with the message, values and all: keep what comes after.
  if (typeof stack === "string") {
    const end = text ? stack.indexOf(text) : 0;
    const frames = stack
      .slice(end === -1 ? 0 : end + text.length)
      .split("\n")
      .filter((line) => /^\s+at .*:\d+:\d+\)?$/.test(line));
    parts.push(...frames);
  }
  if (cause && depth < MAX_DEPTH) parts.push(`caused by ${describe(cause, depth + 1)}`);
  return parts.join("\n");
}

function withoutValues({ name, code }: ErrorFields, message: string): string {
  const params = message.search(/\n?params:/);
  if (params !== -1) return message.slice(0, params);
  // A Postgres error (five-character SQLSTATE): its text can quote a value.
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return "";
  return name === "DrizzleQueryError" ? "" : message;
}
