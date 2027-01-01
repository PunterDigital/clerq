import { TRPCError } from "@trpc/server";
import { and, desc, eq, gt, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/db";
import { describeUserAgent } from "@/lib/user-agent";
import { listAccountEvents } from "@/modules/history/service";
import { withPersonHistory } from "@/server/history";

import { browserProcedure, createTRPCRouter } from "../init";

// Settings -> Account (#7209): someone's own sign-in, whatever business they
// have open. A platform admin who is viewing as someone sees none of it.
const ownAccount = browserProcedure.use(({ ctx, next }) => {
  if (ctx.impersonation) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Not available while viewing as another user",
    });
  }
  return next({ ctx });
});

const { account, session } = schema;

export const accountRouter = createTRPCRouter({
  overview: ownAccount.query(async ({ ctx }) => {
    const db = getDb();
    const userId = ctx.session.user.id;
    const [password, [user], sessions] = await Promise.all([
      db
        .select({ id: account.id })
        .from(account)
        .where(
          and(
            eq(account.userId, userId),
            eq(account.providerId, "credential"),
            isNotNull(account.password),
          ),
        ),
      db
        .select({ hasSecondStep: schema.user.twoFactorEnabled })
        .from(schema.user)
        .where(eq(schema.user.id, userId)),
      // Never the token: whoever has it is signed in.
      db
        .select({
          id: session.id,
          userAgent: session.userAgent,
          ipAddress: session.ipAddress,
          signedInAt: session.createdAt,
          lastActiveAt: session.updatedAt,
        })
        .from(session)
        .where(and(eq(session.userId, userId), gt(session.expiresAt, new Date())))
        .orderBy(desc(session.updatedAt)),
    ]);
    return {
      email: ctx.session.user.email,
      hasPassword: password.length > 0,
      hasSecondStep: Boolean(user?.hasSecondStep),
      sessions: sessions
        .map(({ userAgent, ...row }) => ({
          ...row,
          device: describeUserAgent(userAgent),
          isCurrent: row.id === ctx.session.session.id,
        }))
        .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent)),
    };
  }),

  endSession: ownAccount
    .input(z.object({ sessionId: z.string().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      if (input.sessionId === ctx.session.session.id) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Use Sign out for this session" });
      }
      // Gone already is fine: that is what was asked for.
      await withPersonHistory(ctx, async (tx, record) => {
        const [ended] = await tx
          .delete(session)
          .where(and(eq(session.id, input.sessionId), eq(session.userId, ctx.session.user.id)))
          .returning({ userAgent: session.userAgent });
        if (ended) {
          await record("account.session_ended", { target: describeUserAgent(ended.userAgent) });
        }
      });
      return { sessionId: input.sessionId };
    }),

  endOtherSessions: ownAccount.mutation(async ({ ctx }) => {
    const ended = await withPersonHistory(ctx, async (tx, record) => {
      const rows = await tx
        .delete(session)
        .where(
          and(eq(session.userId, ctx.session.user.id), ne(session.id, ctx.session.session.id)),
        )
        .returning({ id: session.id });
      if (rows.length > 0) await record("account.other_sessions_ended");
      return rows.length;
    });
    return { ended };
  }),

  // When the password, the second step or the sessions changed (#8761).
  history: ownAccount
    .input(
      z.object({
        page: z.number().int().min(1).max(100_000).default(1),
        pageSize: z.number().int().min(1).max(100).default(10),
      }),
    )
    .query(({ ctx, input }) => listAccountEvents(getDb(), ctx.session.user.id, input)),
});
