import { mailWarning } from "@/lib/mail-config";

// Checks run once when the server boots (instrumentation.ts), #5584.

// Values of BETTER_AUTH_SECRET that this repository has published. A secret
// signs sessions and PDF links, so one that anyone can read protects nothing.
// server/hardening.test.ts checks that no file has one that is missing here.
export const PUBLIC_SECRETS: readonly string[] = [
  "clerq-dev-secret-change-me", // docker-compose.yml
  "change-me", // .env.example, until #7302
  "preview-secret-not-used-anywhere-real", // preview/docker-compose.coolify.yml
];

// Shorter ones start with a warning (#7302): they aren't public, so a working
// instance doesn't stop because of it.
const MIN_SECRET_LENGTH = 32;

const HOW_TO_FIX =
  "Set BETTER_AUTH_SECRET to a long random value (e.g. `openssl rand -base64 32`). " +
  "Everyone has to sign in again after the change.";

// The address docker compose publishes the app on (APP_BIND). Not set outside
// docker compose, where BETTER_AUTH_URL is all there is to go by.
function isLoopbackBind(bind: string | undefined): boolean {
  const address = bind?.trim();
  if (!address) return true;
  return (
    address === "localhost" ||
    address === "::1" ||
    address === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(address)
  );
}

function isLocalUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "127.0.0.1" ||
      host === "[::1]"
    );
  } catch {
    return false;
  }
}

type SecretEnv = {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  APP_BIND?: string;
};

// Why the server must not start with this environment, or null. A published
// secret stays allowed while the instance only answers on localhost (trying
// Clerq out); served anywhere else it's refused.
export function insecureSecretProblem(env: SecretEnv): string | null {
  const secret = env.BETTER_AUTH_SECRET?.trim() ?? "";
  if (!PUBLIC_SECRETS.includes(secret)) return null;
  const local = isLocalUrl(env.BETTER_AUTH_URL);
  if (local && isLoopbackBind(env.APP_BIND)) return null;
  const reason = local
    ? `APP_BIND is ${env.APP_BIND}, so other machines can reach this instance`
    : `BETTER_AUTH_URL is ${env.BETTER_AUTH_URL || "not set"}`;
  return `BETTER_AUTH_SECRET is still the example value "${secret}" while ${reason}. ${HOW_TO_FIX}`;
}

// A private secret that is easy to guess because it's short, or null. Never
// repeats the value.
export function shortSecretWarning(env: SecretEnv): string | null {
  const length = env.BETTER_AUTH_SECRET?.trim().length ?? 0;
  if (length === 0 || length >= MIN_SECRET_LENGTH) return null;
  if (isLocalUrl(env.BETTER_AUTH_URL) && isLoopbackBind(env.APP_BIND)) return null;
  return `BETTER_AUTH_SECRET is shorter than ${MIN_SECRET_LENGTH} characters. ${HOW_TO_FIX}`;
}

// Logs the problem and stops the process. Node.js runtime only.
export function enforceStartupChecks(): void {
  const env = {
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    APP_BIND: process.env.APP_BIND,
  };
  const problem = insecureSecretProblem(env);
  if (problem) {
    console.error(`Clerq refused to start: ${problem}`);
    process.exit(1);
  }
  for (const warning of [shortSecretWarning(env), mailWarning(process.env)]) {
    if (warning) console.warn(`Clerq: ${warning}`);
  }
}
