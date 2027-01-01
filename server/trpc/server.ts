import "server-only";

import { TRPCError } from "@trpc/server";
import { headers } from "next/headers";
import { cache } from "react";

import { logError } from "@/lib/log-error";
import { getRequestSession, requestAuthLoaders } from "@/server/request-scope";

import { GENERIC_ERROR_MESSAGE, isUnexpectedError } from "./errors";
import { contextFromSession, createCallerFactory } from "./init";
import { appRouter } from "./routers/_app";

// tRPC runs the caller's context callback on every procedure call. Built
// once per request instead (React cache), on the same session the layout
// read, with loaders that share its suspension and membership checks
// (#5694): a page making six calls no longer repeats them six times.
const getRscContext = cache(async () =>
  contextFromSession(await headers(), await getRequestSession(), requestAuthLoaders),
);

// Direct server-side caller for React Server Components. Detached from the
// query client on purpose - RSC reads do not need hydration here yet.
// An unexpected error is logged here like everywhere else (#7261), and the page
// gets a plain one in its place: throwing from onError replaces the original.
export const caller = createCallerFactory(appRouter)(getRscContext, {
  onError({ error, path, ctx }) {
    if (!isUnexpectedError(error) || isNextSignal(error.cause)) return;
    logError(`page ${path ?? "?"}`, error, ctx?.session?.user.id);
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: GENERIC_ERROR_MESSAGE });
  },
});

// Next.js steers rendering with errors of its own (a redirect, a page that turns
// out to be dynamic). They carry a digest and have to reach it unchanged.
function isNextSignal(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "digest" in cause;
}
