import { defineConfig, devices } from "@playwright/test";

import {
  E2E_VERSION,
  MAIL_APP_URL,
  OPENROUTER_STUB_PORT,
  SMTP_STUB_HTTP_PORT,
  SMTP_STUB_PORT,
} from "./e2e/env";

// Browser smoke tests against the production build. Expects a migrated and
// seeded database (pnpm db:migrate && pnpm db:seed) and a finished
// `pnpm build`; CI does both before `pnpm test:e2e`. Point DATABASE_URL at a
// throwaway database - the tests create records.
const port = Number(process.env.E2E_PORT ?? 3100);
const baseURL = `http://localhost:${port}`;

const appEnv = (url: string) => ({
  PORT: new URL(url).port,
  HOSTNAME: "127.0.0.1",
  BETTER_AUTH_URL: url,
  BETTER_AUTH_SECRET:
    process.env.BETTER_AUTH_SECRET ?? "e2e-only-secret-not-used-anywhere-real",
  // The scheduler and update checker have nothing to do in a smoke test.
  CLERQ_DISABLE_SCHEDULER: "1",
});

export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    // Signs in once for the specs that share the session (e2e/auth.setup.ts).
    {
      name: "setup",
      testMatch: /auth\.setup\.ts$/,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
  ],
  webServer: [
    {
      // Stands in for OpenRouter, so "Scan with AI" (and bulk upload) can be
      // tested without a key or the network.
      command: "node e2e/openrouter-stub.mjs",
      url: `http://127.0.0.1:${OPENROUTER_STUB_PORT}/health`,
      reuseExistingServer: false,
      env: { OPENROUTER_STUB_PORT: String(OPENROUTER_STUB_PORT) },
    },
    {
      // The standalone server the Docker image runs, minus the image: Next
      // leaves static assets and public/ for the deployer to copy in.
      command: `node scripts/e2e-server.mjs`,
      url: `${baseURL}/sign-in`,
      timeout: 120_000,
      reuseExistingServer: false,
      env: {
        ...appEnv(baseURL),
        // Set at runtime only, never at build time: /version must report it,
        // which proves the route isn't prerendered. Newer than any release, so
        // no "update available" banner.
        CLERQ_VERSION: E2E_VERSION,
        // Receipt scanning on, pointed at the stub above.
        OPENROUTER_API_KEY: "e2e-stub-key",
        OPENROUTER_BASE_URL: `http://127.0.0.1:${OPENROUTER_STUB_PORT}/api/v1`,
      },
    },
    {
      command: "pnpm exec tsx e2e/smtp-stub.ts",
      url: `http://127.0.0.1:${SMTP_STUB_HTTP_PORT}/mails`,
      reuseExistingServer: false,
      env: {
        SMTP_STUB_PORT: String(SMTP_STUB_PORT),
        SMTP_STUB_HTTP_PORT: String(SMTP_STUB_HTTP_PORT),
      },
    },
    {
      // The same app and database once more, with mail and email verification
      // on. e2e/account.spec.ts uses it; every other spec runs without.
      command: "node scripts/e2e-server.mjs",
      url: `${MAIL_APP_URL}/sign-in`,
      timeout: 120_000,
      reuseExistingServer: false,
      env: {
        ...appEnv(MAIL_APP_URL),
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(SMTP_STUB_PORT),
        MAIL_FROM: "Clerq <clerq@example.com>",
        CLERQ_REQUIRE_EMAIL_VERIFICATION: "1",
      },
    },
  ],
});
