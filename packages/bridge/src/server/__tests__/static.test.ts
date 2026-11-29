/**
 * Tests that every module the PWA imports is listed for compiled builds.
 *
 * Dev mode serves static files from disk, so a JS module missing from
 * EMBEDDED_FILES still loads in dev — but a compiled binary only serves
 * what is embedded, and a missing import is a 404 that fails the app
 * load. This test reads static.ts as text (it does not import the
 * module: bun 1.3.9 mishandles `with { type: "file" }` under bun test)
 * and asserts each app.js import and index.html asset is listed.
 * A packaged-startup smoke test (packaged-startup.e2e.ts) additionally
 * compiles a binary and GETs /js/brightness-activity.js.
 */

import { describe, expect, test } from "bun:test";

const staticSource = await Bun.file(new URL("../static.ts", import.meta.url)).text();

function embeddedPaths(source: string): Set<string> {
  const paths = new Set<string>();
  const matches = source.matchAll(
    /["'](\/(?:index\.html|css|js|icons|sw\.js|manifest\.json)[^"']*)["']\s*:/g
  );
  for (const match of matches) {
    if (match[1]) {
      paths.add(match[1]);
    }
  }
  return paths;
}

describe("EMBEDDED_FILES", () => {
  test("embeds brightness-activity.js with a file import", () => {
    expect(staticSource).toMatch(
      /from\s+"\.\.\/\.\.\/\.\.\/web\/js\/brightness-activity\.js"\s+with\s+\{\s*type:\s*"file"\s*\}/
    );
    expect(staticSource).toContain('"/js/brightness-activity.js"');
  });

  test("embeds every module app.js imports", async () => {
    const appJs = await Bun.file(new URL("../../../../web/js/app.js", import.meta.url)).text();
    const imports = [...appJs.matchAll(/from\s+"(\.\/[^\"]+\.js)"/g)]
      .map((m) => m[1])
      .filter((spec): spec is string => spec !== undefined);
    const paths = embeddedPaths(staticSource);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      const urlPath = `/js/${spec.slice(2)}`;
      expect(paths.has(urlPath)).toBe(true);
    }
  });

  test("embeds every file index.html loads", async () => {
    const indexHtml = await Bun.file(new URL("../../../../web/index.html", import.meta.url)).text();
    const localRefs = [...indexHtml.matchAll(/(?:href|src)="((?:css|js)\/[^\"]+)"/g)]
      .map((m) => m[1])
      .filter((ref): ref is string => ref !== undefined)
      .map((ref) => `/${ref}`);
    const paths = embeddedPaths(staticSource);
    expect(localRefs.length).toBeGreaterThan(0);
    for (const urlPath of localRefs) {
      expect(paths.has(urlPath)).toBe(true);
    }
  });
});
