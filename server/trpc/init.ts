import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";

import { getDb } from "@/db";
import { PERMISSION_META, type Permission } from "@/modules/authz";
import {
  getBusinessSuspension,
  getUserSuspension,
  type Suspension,
} from "@/modules/platform/service";
import { getAdminAccess } from "@/modules/platform/second-step";
import type { ConnectionAccess } from "@/lib/oauth-scopes";
import type { ActiveImpersonation } from "@/modules/platform/impersonation";
import type { Session } from "@/server/auth";
import {
  getActiveMembership,
  getMembershipIn,
  type ActiveMembership,
} from "@/server/membership";
import { getEffectiveSession, type AppSession } from "@/server/session";

import { publicErrorMessage } from "./errors";

function suspensionMessage(scope: "account" | "business", reason: string | null): string {
  const subject = scope === "account" ? "Your account" : "This business";
  return reason ? `${subject} has been suspended: ${reason}` : `${subject} has been suspended`;
}

// Set when the request was authenticated with an API key rather than a browser
// session (see server/api-keys.ts). The key pins the business it was made in
// and limits read-only keys to queries.
export type ApiKeyPrincipal = {
  id: string;
  businessId: string;
  scope: "read" | "write";
};

export type TRPCContext = {
  headers: Headers;
  session: Session | null;
  apiKey?: ApiKeyPrincipal;
  // Set when the request came from an AI app connected over OAuth (MCP): what
  // the user approved for it (lib/oauth-scopes.ts).
  connection?: { access: ConnectionAccess };
  // Set while a platform admin is viewing the app as session.user (see
  // modules/platform/impersonation.ts). Every mutation is refused then.
  impersonation?: ActiveImpersonation;
  // How the middleware below reads suspensions and the active membership.
  // Left out (the /api/trpc route, API keys, MCP), each procedure call
  // queries the database. The RSC caller passes request-scoped, memoized
  // ones (server/request-scope.ts), so one page render checks once (#5694).
  loaders?: AuthLoaders;
};

export type AuthLoaders = {
  userSuspension: (userId: string) => Promise<Suspension | null>;
  activeMembership: (userId: string) => Promise<ActiveMembership | null>;
  businessSuspension: (businessId: string) => Promise<Suspension | null>;
};

// Whether this caller may only look: a read-only API key, or an AI app that was
// approved for reading. Queries that hand out or record something check it too
// (invitation links, "sent as an e-invoice").
export function isReadOnlyCaller(ctx: Pick<TRPCContext, "apiKey" | "connection">): boolean {
  return ctx.apiKey?.scope === "read" || ctx.connection?.access === "read";
}

// Whether an app is calling (an API key, or a connected AI app) and not a person
// in the browser. Where clients pay, and who owns the business, is for people
// (#7278).
export function isAppCaller(ctx: Pick<TRPCContext, "apiKey" | "connection">): boolean {
  return Boolean(ctx.apiKey ?? ctx.connection);
}

export const BANK_DETAILS_IN_CLERQ_ONLY =
  "An app can't change bank details (IBAN and BIC). Nothing was saved. Someone who may edit settings can change them in Clerq, under Settings -> E-invoicing.";

export const OWNER_INVITE_IN_CLERQ_ONLY =
  "An app can't invite an owner. Nobody was invited. An owner can do it in Clerq, under Settings -> Team, or you can invite this person as a member.";

const databaseLoaders: AuthLoaders = {
  userSuspension: (userId) => getUserSuspension(getDb(), userId),
  activeMembership: (userId) => getActiveMembership(userId),
  businessSuspension: (businessId) => getBusinessSuspension(getDb(), businessId),
};

export const createTRPCContext = async (opts: {
  headers: Headers;
}): Promise<TRPCContext> => {
  return contextFromSession(opts.headers, await getEffectiveSession(opts.headers));
};

// The context for an already-resolved session (the RSC caller resolves it
// once per request and shares it with the layout).
export function contextFromSession(
  headers: Headers,
  effective: AppSession | null,
  loaders?: AuthLoaders,
): TRPCContext {
  const base: TRPCContext = loaders
    ? { headers, session: null, loaders }
    : { headers, session: null };
  if (!effective) return base;
  const { impersonation, ...session } = effective;
  return impersonation ? { ...base, session, impersonation } : { ...base, session };
}

const t = initTRPC.context<TRPCContext>().create({
  transformer: superjson,
  // Input validation failures arrive as a ZodError wrapped in the TRPCError's
  // cause. By default tRPC stringifies the whole issue array into `message`,
  // which then leaks as raw JSON into any UI that renders `error.message`.
  // Surface the first issue's human-readable message instead, and expose the
  // structured issues under `data.zodError` for forms that want field detail.
  errorFormatter({ shape, error }) {
    // An unexpected error's text never reaches the client (#5584, #7261).
    const message = publicErrorMessage(error);
    if (message !== error.message) {
      // Nor does the stack, which starts with that text (development only).
      return { ...shape, message, data: { ...shape.data, stack: undefined } };
    }
    if (error.cause instanceof ZodError) {
      const [firstIssue] = error.cause.issues;
      if (firstIssue) {
        return {
          ...shape,
          message: firstIssue.message,
          data: { ...shape.data, zodError: error.cause.issues },
        };
      }
    }
    return shape;
  },
});

export const createTRPCRouter = t.router;
export const createCallerFactory = t.createCallerFactory;
// Postgres can't store a NUL character in text, so such input would only fail
// later, as a database error. Refused here for every procedure, and with them
// the API and the AI tools, which go through the same ones (#7261).
export const publicProcedure = t.procedure.use(async ({ getRawInput, next }) => {
  if (hasNul(await getRawInput())) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Text can't contain NUL characters",
    });
  }
  return next();
});

function hasNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\0");
  if (Array.isArray(value)) return value.some(hasNul);
  if (typeof value !== "object" || value === null || value instanceof Date) return false;
  return Object.entries(value).some(([key, held]) => hasNul(key) || hasNul(held));
}

// A signed-in caller, by browser session or API key. Not exported: an API key
// may only reach business-scoped procedures (below), never account-level ones.
const sessionProcedure = publicProcedure.use(async ({ ctx, next, type }) => {
  if (!ctx.session) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in first" });
  }
  // A moderation suspension is the lowest gate, below even tenancy: a
  // suspended account can't act anywhere, not even to accept a fresh invite.
  const loaders = ctx.loaders ?? databaseLoaders;
  const suspension = await loaders.userSuspension(ctx.session.user.id);
  if (suspension) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: suspensionMessage("account", suspension.reason),
    });
  }
  // Impersonation is for looking, never for acting in someone's name. The
  // one way out, impersonation.stop, is built on publicProcedure instead.
  if (ctx.impersonation && type !== "query") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Read-only while viewing as another user",
    });
  }
  if (isReadOnlyCaller(ctx) && type !== "query") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: ctx.apiKey ? "This API key is read-only" : "This connection is read-only",
    });
  }
  return next({ ctx: { ...ctx, session: ctx.session } });
});

// Account-level procedures (create or switch a business, accept an invite,
// platform admin). Browser sessions only: an API key is bound to one business
// and must not change the account it acts for.
export const authedProcedure = sessionProcedure.use(({ ctx, next }) => {
  if (ctx.apiKey) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "API keys can only act inside their business",
    });
  }
  return next({ ctx });
});

// What belongs to the person rather than to a business, such as their sessions
// and connected apps. Browser sessions only: neither an API key nor a connected
// AI app may look at it or change it.
export const browserProcedure = authedProcedure.use(({ ctx, next }) => {
  if (ctx.connection) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "A connected app can't manage your account",
    });
  }
  return next({ ctx });
});

// The tenancy boundary: every business-scoped procedure derives business_id
// from the caller's active membership, never from client input. The active
// business is the one the user has switched to (their userActiveBusiness
// pointer), falling back to their oldest membership - see getActiveMembership.
// An API key instead always resolves to the business it was made in.
export const businessProcedure = sessionProcedure.use(async ({ ctx, next }) => {
  const loaders = ctx.loaders ?? databaseLoaders;
  const active = ctx.apiKey
    ? await getMembershipIn(ctx.session.user.id, ctx.apiKey.businessId)
    : await loaders.activeMembership(ctx.session.user.id);
  if (!active) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Create a business first",
    });
  }
  const businessSuspension = await loaders.businessSuspension(active.businessId);
  if (businessSuspension) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: suspensionMessage("business", businessSuspension.reason),
    });
  }
  return next({
    ctx: {
      ...ctx,
      businessId: active.businessId,
      businessMemberId: active.businessMemberId,
      // The stored role key ("owner".."viewer" or "custom"). Use it only for
      // ownership checks (=== "owner"); for everything else gate on
      // permissions below.
      businessRole: active.role,
      businessRoleId: active.customRoleId,
      roleName: active.roleName,
      // The caller's resolved permissions (role + per-member overrides).
      // Gate on this, never on businessRole directly - a member's individual
      // grants and denies only show up here.
      permissions: active.permissions,
    },
  });
});

// Throws FORBIDDEN unless the permission set holds `permission`. Use inside a
// businessProcedure when a single handler needs more than one permission, or
// when the gate is conditional; otherwise prefer permissionProcedure below.
export function requirePermission(
  permissions: ReadonlySet<Permission>,
  permission: Permission,
): void {
  if (!permissions.has(permission)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `You don't have permission to ${PERMISSION_META[permission].label.toLowerCase()}`,
    });
  }
}

// The common case: a procedure that requires exactly one permission. Builds on
// businessProcedure, so it also carries the tenancy boundary and session.
export const permissionProcedure = (permission: Permission) =>
  businessProcedure.use(({ ctx, next }) => {
    requirePermission(ctx.permissions, permission);
    return next({ ctx });
  });

// Platform administration is a separate, cross-tenant capability - it builds
// on authedProcedure (session + not-suspended), never on businessProcedure,
// because a platform admin need not belong to any business at all.
export const platformAdminProcedure = authedProcedure.use(async ({ ctx, next }) => {
  const access = await getAdminAccess(getDb(), ctx.session.user.id);
  if (!access) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Platform admin access required",
    });
  }
  if (access.status === "closed") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Turn on the second step at sign-in to use System Administration",
    });
  }
  return next({ ctx: { ...ctx, isPlatformAdmin: true as const } });
});
