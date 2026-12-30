// What a connected AI app (an MCP client) may do in Clerq. Used by the
// authorization server (server/auth.ts), the consent page and the MCP route, so
// what someone approves is what the app gets (#7240).

export const READ_SCOPE = "clerq:read";
export const WRITE_SCOPE = "clerq:write";
export const CLERQ_SCOPES = [READ_SCOPE, WRITE_SCOPE];

export type ConnectionAccess = "read" | "write";

// Read-only takes an app that asks for exactly that. One that names neither
// scope gets full access, as every app did before the scopes existed: apps
// that are connected already keep working, and the consent page says "full
// access" for each new one.
export function accessForScopes(scopes: readonly string[]): ConnectionAccess {
  if (scopes.includes(WRITE_SCOPE)) return "write";
  return scopes.includes(READ_SCOPE) ? "read" : "write";
}
