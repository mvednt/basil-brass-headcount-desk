import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end configuration.
 *
 * The web server is started with a dedicated database file and the demo
 * transport, so a run can never touch a real mailbox and never disturbs the
 * local demo store.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: process.env.BB_E2E_BASE_URL ?? "http://127.0.0.1:3111",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: process.env.BB_E2E_BASE_URL
    ? undefined
    : {
        command: "npm run build && npm run start -- --port 3111",
        url: "http://127.0.0.1:3111",
        reuseExistingServer: false,
        timeout: 180_000,
        env: {
          BB_DB_PATH: "./data/e2e.db",
          BB_MAIL_TRANSPORT: "simulated",
          BB_MODEL_PROVIDER: "deterministic",
        },
      },
});
