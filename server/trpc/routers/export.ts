import { TRPCError } from "@trpc/server";

import { getDb } from "@/db";
import { storedReceiptBytes } from "@/modules/expenses/storage";
import { exportBusinessData } from "@/modules/export/service";
import { recordExport } from "@/server/history";
import { downloadLimits, takeUse, waitText } from "@/server/usage-limit";

import { createTRPCRouter, permissionProcedure } from "../init";

// The "export everything" capability. businessId comes from the tenancy
// boundary (permissionProcedure builds on businessProcedure), never from
// client input, so a caller can only ever export their own active business.
// The download route in app/api/export serves the same data as a file; this
// procedure is the programmatic entry point. It answers in one piece, so a
// business with a lot of receipts has to use the file (#7282).
const MAX_RECEIPT_BYTES = 50 * 1024 * 1024;

export const exportRouter = createTRPCRouter({
  everything: permissionProcedure("data.export").query(async ({ ctx }) => {
    // Viewing as a user is for diagnosing, not for taking a copy of their data.
    if (ctx.impersonation) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Data export is off while viewing as another user",
      });
    }
    const wait = takeUse(downloadLimits("export", ctx.session.user.id));
    if (wait > 0) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: `That's a lot of downloads at once - try again ${waitText(wait)}`,
      });
    }
    if ((await storedReceiptBytes(getDb(), ctx.businessId)) > MAX_RECEIPT_BYTES) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "This export is too large to return at once - download it from /api/export",
      });
    }
    await recordExport(
      ctx.headers,
      { businessId: ctx.businessId, userId: ctx.session.user.id },
      "all data (JSON)",
    );
    return exportBusinessData(getDb(), ctx.businessId);
  }),
});
