// Where a connecting app (MCP client) may ask Clerq to send people back to.
// Anyone can register an app, and the consent page navigates to this address,
// so a `javascript:` one would run on Clerq's own origin (#7197). Used on both
// sides: server/auth.ts, server/mcp/consent-request.ts and the consent form.

// Desktop apps that open themselves through their own scheme. A new one is
// added here once its documentation names the scheme; an app that listens on
// localhost or has an https address needs no entry.
const APP_SCHEMES = new Set([
  "com.raycast:",
  "cursor:",
  "raycast:",
  "vscode-insiders:",
  "vscode:",
  "warp:",
  "windsurf:",
]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isAllowedRedirectUri(value: unknown): value is string {
  // Better Auth stores an app's addresses in one comma-joined column and
  // splits it again later: a comma would smuggle in a second, unchecked one.
  if (typeof value !== "string" || value.includes(",")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return APP_SCHEMES.has(url.protocol);
}

// The address the consent endpoint answers with: the app's own, plus a query
// (`code`, `state`, `error`) in which a comma is harmless.
export function isAllowedRedirectTarget(value: unknown): value is string {
  return typeof value === "string" && isAllowedRedirectUri(value.split("?", 1)[0]);
}
