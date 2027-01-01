import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { getDb } from "@/db";
import { listEvents } from "@/modules/history/service";

import { businessProcedure, createTRPCRouter, platformAdminProcedure } from "../init";

const pageSchema = z.object({
  page: z.number().int().min(1).max(100_000).default(1),
  pageSize: z.number().int().min(1).max(100).default(50),
});

// Who changed roles, bank details and API keys, and who exported data (#7889).
// A business's history is for its owners alone: no permission opens it, so it
// can't be handed out with a custom role either.
export const historyRouter = createTRPCRouter({
  list: businessProcedure.input(pageSchema).query(({ ctx, input }) => {
    if (ctx.businessRole !== "owner") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only an owner can see the history",
      });
    }
    return listEvents(getDb(), ctx.businessId, input);
  }),

  platform: platformAdminProcedure
    .input(pageSchema)
    .query(({ input }) => listEvents(getDb(), null, input)),
});
