import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";

import { MAX_BATCH_SIZE } from "@/lib/limits";
import { logError } from "@/lib/log-error";
import { isUnexpectedError } from "@/server/trpc/errors";
import { requestLimits, takeUse, waitText } from "@/server/usage-limit";
import { createTRPCContext } from "@/server/trpc/init";
import { appRouter } from "@/server/trpc/routers/_app";

// CSRF (#5584): the session cookie is SameSite=Lax, and the PR previews
// (*.preview.useclerq.net) count as the same site. tRPC 11 also accepts
// multipart/form-data, which a plain HTML form on such a site can POST with
// the cookie attached. Our client always sends JSON, and a cross-site JSON
// POST needs a CORS preflight we never answer, so anything else is refused
// before it reaches a procedure.
function isJson(req: Request): boolean {
  const type = req.headers.get("content-type") ?? "";
  return type.split(";")[0].trim().toLowerCase() === "application/json";
}

async function createLimitedContext(req: Request) {
  const ctx = await createTRPCContext({ headers: req.headers });
  const wait = ctx.session ? takeUse(requestLimits("trpc", ctx.session.user.id)) : 0;
  if (wait > 0) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: `Too many requests - try again ${waitText(wait)}`,
    });
  }
  return ctx;
}

const handler = (req: Request) => {
  if (req.method === "POST" && !isJson(req)) {
    return new Response(
      JSON.stringify({ error: { message: "Send tRPC requests as application/json" } }),
      { status: 415, headers: { "Content-Type": "application/json" } },
    );
  }
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router: appRouter,
    createContext: () => createLimitedContext(req),
    maxBatchSize: MAX_BATCH_SIZE,
    onError({ error, path, ctx }) {
      // The client only sees a generic message for internal errors (see
      // server/trpc/errors.ts), so keep the real one in the server log.
      if (isUnexpectedError(error)) {
        logError(`tRPC ${path ?? "?"}`, error, ctx?.session?.user.id);
      }
    },
  });
};

export { handler as GET, handler as POST };
