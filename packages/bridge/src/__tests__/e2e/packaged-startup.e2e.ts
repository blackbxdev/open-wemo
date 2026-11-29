/**
 * Packaged-startup smoke test.
 *
 * Compiles a tiny static-file server (so `with { type: "file" }` embeddings
 * are actually packed) and asserts /js/brightness-activity.js returns 200
 * with the BrightnessActivity source. Dev mode serves from disk and hides
 * a missing EMBEDDED_FILES entry; a packaged 404 hangs the PWA on Loading.
 *
 * Excluded from default `bun test` discovery (*.e2e.ts). Run with:
 *   bun test ./packages/bridge/src/__tests__/e2e/packaged-startup.e2e.ts
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../../../../");
const ENTRY = join(REPO_ROOT, "packages/bridge/scripts/packaged-static-smoke.ts");

const workDir = mkdtempSync(join(tmpdir(), "open-wemo-packaged-"));
const outfile = join(workDir, "packaged-static-smoke");
let child: ReturnType<typeof Bun.spawn> | null = null;

afterAll(() => {
  child?.kill();
  rmSync(workDir, { recursive: true, force: true });
});

describe("packaged startup", () => {
  test("compiled binary serves brightness-activity.js", async () => {
    const build = Bun.spawn(["bun", "build", ENTRY, "--compile", "--outfile", outfile], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const buildExit = await build.exited;
    const buildErr = await new Response(build.stderr).text();
    expect(buildExit).toBe(0);
    expect(buildErr).not.toMatch(/error/i);

    child = Bun.spawn([outfile], {
      cwd: workDir,
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = child.stdout;
    if (!(stdout instanceof ReadableStream)) {
      throw new Error("expected piped stdout");
    }
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let url = "";
    const deadline = Date.now() + 15000;
    let buf = "";
    while (Date.now() < deadline && !url) {
      const result = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value?: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true }), 500)
        ),
      ]);
      if (result.value) {
        buf += decoder.decode(result.value, { stream: true });
      }
      const match = buf.match(/READY (http:\/\/127\.0\.0\.1:\d+)/);
      if (match?.[1]) {
        url = match[1];
      }
      if (result.done && !url && Date.now() >= deadline) break;
    }
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const res = await fetch(`${url}/js/brightness-activity.js`);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("class BrightnessActivity");

    const index = await fetch(`${url}/`);
    expect(index.status).toBe(200);
    const html = await index.text();
    expect(html).toContain("app.js");
  }, 60000);
});
