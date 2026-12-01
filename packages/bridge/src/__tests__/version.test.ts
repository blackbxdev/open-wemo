import { expect, test } from "bun:test";
import { join } from "node:path";
import bridgePackage from "../../package.json";
import { createApp } from "../server";

test("GET /api reports the bridge package version", async () => {
  const app = createApp({ enableLogging: false });
  const response = await app.request("/api");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ version: bridgePackage.version });
});

test("--version prints the bridge package version", () => {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, "../main.ts"), "--version"],
    { timeout: 5000 }
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe(`Open Wemo Bridge v${bridgePackage.version}`);
});
