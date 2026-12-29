import { z } from "zod";

import { getDb } from "@/db";
import { canSeeClientPrices } from "@/modules/authz/visibility";
import {
  clientBudgetStatus,
  memberBudgetStatuses,
  projectBudgetStatus,
} from "@/modules/reports/budgets";
import { profitSummary } from "@/modules/reports/profit";
import { profitTotalSummary } from "@/modules/reports/profit-total";

import { createTRPCRouter, permissionProcedure, requirePermission } from "../init";

// Profit is margin-sensitive (it exposes internal costs), so it sits behind
// reports.viewProfit. Budget burn-down shows what the client pays, so it needs
// the same rights as the client rates themselves (#7225).
export const reportsRouter = createTRPCRouter({
  profit: permissionProcedure("reports.viewProfit")
    .input(
      z
        .object({ from: z.date().optional(), to: z.date().optional() })
        .optional(),
    )
    .query(({ ctx, input }) =>
      profitSummary(getDb(), ctx.businessId, {
        from: input?.from,
        to: input?.to,
      }),
    ),

  // Same accrual (invoice basis) scope as `profit`, but converted to the
  // business's base currency at the rate in effect on each transaction's
  // own date rather than left as separate per-currency rows.
  profitTotal: permissionProcedure("reports.viewProfit")
    .input(
      z
        .object({ from: z.date().optional(), to: z.date().optional() })
        .optional(),
    )
    .query(({ ctx, input }) =>
      profitTotalSummary(getDb(), ctx.businessId, {
        from: input?.from,
        to: input?.to,
      }),
    ),

  clientBudget: permissionProcedure("clients.view")
    .input(z.object({ clientId: z.string().uuid() }))
    .query(({ ctx, input }) =>
      clientBudgetStatus(getDb(), ctx.businessId, input.clientId),
    ),

  clientMemberBudgets: permissionProcedure("clients.view")
    .input(z.object({ clientId: z.string().uuid() }))
    .query(({ ctx, input }) =>
      memberBudgetStatuses(getDb(), ctx.businessId, input.clientId),
    ),

  projectBudget: permissionProcedure("projects.view")
    .input(z.object({ projectId: z.string().uuid() }))
    .query(({ ctx, input }) => {
      if (!canSeeClientPrices(ctx.permissions)) {
        requirePermission(ctx.permissions, "clients.view");
      }
      return projectBudgetStatus(getDb(), ctx.businessId, input.projectId);
    }),
});
