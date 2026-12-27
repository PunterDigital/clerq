import { describe, expect, it } from "vitest";

import { isAllowedRedirectTarget, isAllowedRedirectUri } from "./oauth-redirect";

const ALLOWED = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://vscode.dev/redirect",
  "http://localhost:51234/callback",
  "http://127.0.0.1/",
  "http://127.0.0.1:33418",
  "http://[::1]:8080/cb",
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "vscode://vscode.github-authentication/did-authenticate",
];

const REFUSED: [string, unknown][] = [
  ["a script address", "javascript:alert(1)//"],
  ["a script address in capitals", "JavaScript:alert(1)"],
  ["a script address with a tab in it", "java\tscript:alert(1)"],
  ["a script address after a space", " javascript:alert(1)"],
  ["a script address behind a comma", "https://a.example/cb,javascript:alert(1)//"],
  ["two good addresses in one", "https://a.example/cb,https://b.example/cb"],
  ["data:", "data:text/html,<script>alert(1)</script>"],
  ["data: without a comma", "data:text/html;base64"],
  ["vbscript:", "vbscript:msgbox(1)"],
  ["blob:", "blob:https://app.useclerq.net/x"],
  ["file:", "file:///etc/passwd"],
  ["http on another host", "http://a.example/cb"],
  ["http on a look-alike of localhost", "http://localhost.a.example/cb"],
  ["an unknown app scheme", "evil-app://cb"],
  ["a relative address", "/oauth/callback"],
  ["nothing", ""],
  ["no text at all", undefined],
  ["a list", ["https://a.example/cb"]],
];

describe("isAllowedRedirectUri", () => {
  it.each(ALLOWED)("allows %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(true);
  });
  it.each(REFUSED)("refuses %s", (_, uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false);
  });
});

describe("isAllowedRedirectTarget", () => {
  it.each(ALLOWED)("allows %s with an answer in the query", (uri) => {
    expect(isAllowedRedirectTarget(`${uri}?code=abc&state=a,b`)).toBe(true);
  });
  it.each(REFUSED)("refuses %s with an answer in the query", (_, uri) => {
    expect(isAllowedRedirectTarget(typeof uri === "string" ? `${uri}?error=x` : uri)).toBe(
      false,
    );
  });
});
