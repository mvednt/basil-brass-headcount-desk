import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts"],
    // Playwright specs live in tests/e2e and are run by `npm run test:e2e`.
    exclude: ["node_modules", ".next", "tests/e2e/**"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Each suite builds its own in-memory database, but config and transport
    // are module-level singletons, so suites must not share a worker.
    pool: "forks",
    poolOptions: { forks: { singleFork: false } },
    reporters: ["default"],
  },
});
