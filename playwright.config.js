import { defineConfig } from "@playwright/test";
process.loadEnvFile();
export default defineConfig({
  testDir: "tests",
  testMatch: "*.spec.js",
  workers: 1,
  use: { baseURL: "https://localhost:8446", ignoreHTTPSErrors: true },
  timeout: 45000,
});
