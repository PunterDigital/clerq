import { TRPCError } from "@trpc/server";

// What a caller may read of an error (#5584). Our own TRPCErrors carry
// messages written for people ("No such invoice"). An unexpected throw
// becomes INTERNAL_SERVER_ERROR with the original message: a host and port, or
// for a database error the SQL, column names and bound values. Those never
// leave the server.
export const GENERIC_ERROR_MESSAGE = "Something went wrong";

// A Drizzle query error, or a Postgres error (a five-character SQLSTATE
// code), anywhere along the cause chain.
export function isDatabaseError(err: unknown): boolean {
  for (let e = err, depth = 0; e && depth < 10; depth += 1) {
    if (typeof e !== "object") return false;
    const { name, message, code, cause } = e as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    if (name === "DrizzleQueryError") return true;
    if (typeof message === "string" && message.startsWith("Failed query")) return true;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && !(e instanceof TRPCError)) {
      return true;
    }
    e = cause;
  }
  return false;
}

// Whether nobody meant this error for the caller: anything that isn't one of
// our TRPCErrors, and a TRPCError that only wraps such a throw. The caller
// gets GENERIC_ERROR_MESSAGE, the server log the rest (lib/log-error.ts).
export function isUnexpectedError(err: unknown): boolean {
  return (
    !(err instanceof TRPCError) || err.code === "INTERNAL_SERVER_ERROR" || isDatabaseError(err)
  );
}

export function publicErrorMessage(err: unknown): string {
  return isUnexpectedError(err) ? GENERIC_ERROR_MESSAGE : (err as TRPCError).message;
}
