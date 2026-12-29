import type { Permission } from "./permissions";

// Which confidential fields a caller may see. The tRPC routers pass their rows
// through these before answering, so the pages, the REST API and MCP (which all
// use the same procedures) follow the same rule.

// What the business pays a team member: only for callers who may view profit
// (#3610, #5583).
const INTERNAL_COST_FIELDS = [
  "internalCostMinor",
  "internalCostCurrency",
  "internalCostUnit",
] as const;

// What the client pays for a project, and its budget (#7225).
const PROJECT_PRICE_FIELDS = [
  "defaultRateMinor",
  "defaultRateCurrency",
  "defaultRateUnit",
  "budgetMinor",
  "budgetCurrency",
] as const;

// The client rate frozen on a time entry.
const ENTRY_PRICE_FIELDS = ["rateMinor", "rateCurrency"] as const;

function without<T extends object>(row: T, fields: readonly string[]): T {
  const copy = { ...row } as Record<string, unknown>;
  for (const field of fields) delete copy[field];
  return copy as T;
}

// Clients' rates and budgets are on the client page and in the project form, so
// whoever may open either of those may see them. A contractor may open neither.
export function canSeeClientPrices(permissions: ReadonlySet<Permission>): boolean {
  return permissions.has("clients.view") || permissions.has("projects.edit");
}

export function hideInternalCost<T extends object>(
  row: T,
  permissions: ReadonlySet<Permission>,
): T {
  return permissions.has("reports.viewProfit") ? row : without(row, INTERNAL_COST_FIELDS);
}

export function hideProjectPrices<T extends object>(
  project: T,
  permissions: ReadonlySet<Permission>,
): T {
  return canSeeClientPrices(permissions) ? project : without(project, PROJECT_PRICE_FIELDS);
}

// Time entries carry both: the internal cost and the client rate at entry time.
export function visibleEntry<T extends object>(
  entry: T,
  permissions: ReadonlySet<Permission>,
): T {
  const row = hideInternalCost(entry, permissions);
  return canSeeClientPrices(permissions) ? row : without(row, ENTRY_PRICE_FIELDS);
}
