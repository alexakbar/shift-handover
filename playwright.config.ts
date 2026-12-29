import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 8091);

export default defineConfig({
  testDir: "test/e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: "npx tsx src/server.ts",
        url: `http://127.0.0.1:${port}/healthz`,
        reuseExistingServer: false,
        env: { HANDOVER_GENERATOR: "fake", PORT: String(port), HOST: "127.0.0.1", LOG_LEVEL: "warn", RATE_LIMIT_PER_MIN: "1000", NODE_ENV: "test" },
      },
});
