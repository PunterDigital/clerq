import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Bundled migrator artifact from `pnpm build:migrator` (third-party code).
    "migrate.mjs",
    // Reports of a local E2E run.
    "playwright-report/**",
    "test-results/**",
  ]),
]);

export default eslintConfig;
