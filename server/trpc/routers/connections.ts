import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { getDb } from "@/db";
import { disconnectApp, listConnectedApps } from "@/server/mcp/connections";

import { authedProcedure, createTRPCRouter } from "../init";

// Settings -> Connect to AI: the AI apps connected to this person's account
// (#7251). They belong to the person, not to a business: an app acts in
// whichever business its user has open. Browser sessions only, so one app can't
// look at or disconnect another.
const ownConnections = authedProcedure.use(({ ctx, next }) => {
  if (ctx.connection) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "A connected app can't manage connected apps",
    });
  }
  return next({ ctx });
});

export const connectionsRouter = createTRPCRouter({
  list: ownConnections.query(({ ctx }) => listConnectedApps(getDb(), ctx.session.user.id)),

  disconnect: ownConnections
    .input(z.object({ clientId: z.string().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      if (!(await disconnectApp(getDb(), ctx.session.user.id, input.clientId))) {
        throw new TRPCError({ code: "NOT_FOUND", message: "This app is not connected any more" });
      }
      return { clientId: input.clientId };
    }),
});
