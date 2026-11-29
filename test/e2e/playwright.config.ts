import { type Project, defineConfig } from "@playwright/test";
import { BRIDGE_ORIGIN, target } from "./target";

const projects: Project[] = [
  { name: "chromium", use: { browserName: "chromium", channel: "chromium" } },
  { name: "msedge", use: { browserName: "chromium", channel: "msedge" } },
  { name: "webkit", use: { browserName: "webkit" } },
];

export default defineConfig({
  testDir: ".",
  testMatch: process.env.E2E_FULL === "1" ? "*.pw.ts" : "core.pw.ts",
  workers: 1, // One fixed-port binary and one saved mock device at a time.
  timeout: 30_000,
  globalTimeout: 6 * 60_000,
  forbidOnly: !!process.env.CI,
  reporter: [["list"], ["json", { outputFile: "output/results.json" }]],
  outputDir: "output",
  use: {
    baseURL: BRIDGE_ORIGIN,
    serviceWorkers: "block", // Exercise requests to the binary, never a service-worker cache.
    screenshot: "only-on-failure",
    actionTimeout: 8_000,
    navigationTimeout: 10_000,
  },
  projects: projects.filter((project) => project.name === target().browser),
});
