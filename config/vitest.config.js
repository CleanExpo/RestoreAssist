import { resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(__dirname, "..");

export default {
  root: repoRoot,
  test: {
    globals: true,
    environment: "node",
    environmentMatchGlobs: [
      ["app/**/__tests__/**/*.test.tsx", "jsdom"],
      ["app/billing/**/__tests__/**/*.test.tsx", "jsdom"],
      ["app/capture/**/__tests__/**/*.test.tsx", "jsdom"],
      ["app/__tests__/**/*.test.tsx", "jsdom"],
      ["components/**/__tests__/**/*.test.tsx", "jsdom"],
    ],
    // Refuses a non-local Postgres and checks every connection (slice 2a).
    setupFiles: [
      resolve(repoRoot, "config/vitest.db-guard.ts"),
      // Testing Library's 1 s async wait is too tight for a loaded CI runner (RA-9098).
      resolve(repoRoot, "config/vitest.dom-async-timeout.ts"),
      resolve(repoRoot, "config/vitest.web-locks.ts"),
    ],
    // Serialize test files — prevents concurrent DB mutations (e.g. backfill
    // deleteMany) from racing against tests that hold long-lived DB fixtures.
    // Default 5s is a flakiness cliff for PDF/SWMS suites (RA-7444).
    testTimeout: 20_000,
    hookTimeout: 20_000,
    maxWorkers: 1,
    minWorkers: 1,
    include: [
      "lib/**/__tests__/**/*.test.ts",
      "app/api/**/__tests__/**/*.test.ts",
      "scripts/**/__tests__/**/*.test.ts",
      "components/**/__tests__/**/*.test.ts",
      "components/**/__tests__/**/*.test.tsx",
      "app/billing/**/__tests__/**/*.test.tsx",
      "app/capture/**/__tests__/**/*.test.tsx",
      "app/dashboard/**/__tests__/**/*.test.tsx",
      "app/invite/**/__tests__/**/*.test.ts",
      "app/portal/**/__tests__/**/*.test.ts",
      "app/portal/**/__tests__/**/*.test.tsx",
      "app/__tests__/**/*.test.tsx",
      "app/setup/**/__tests__/**/*.test.tsx",
      "app/onboarding/**/__tests__/**/*.test.tsx",
      "data/content/videos/__tests__/**/*.test.ts",
      "tests/unit/**/*.test.ts",
    ],
    exclude: [
      "e2e/**",
      "node_modules/**",
      ".next/**",
      // Requires live DB connection — run in CI with DB provisioned
      "lib/rag/__tests__/prisma-iicrc-chunk.test.ts",
    ],
  },
  resolve: {
    alias: {
      // Next.js replaces this marker during its build. Vitest runs outside the
      // Next resolver, so map it to a no-op test module instead of making every
      // server-only caller fail during collection.
      "server-only": resolve(repoRoot, "tests/stubs/server-only.ts"),
      "@/content": resolve(repoRoot, "data/content"),
      "@": repoRoot,
    },
  },
};
