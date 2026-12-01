import { describe, expect, test } from "bun:test";
import { isCompiledBinary } from "../static";

describe("isCompiledBinary", () => {
  test.each([
    "/$bunfs/root/packages/bridge/src/server",
    "$bunfs/root/packages/bridge/src/server",
    "/$bunfs",
    "B:/~BUN/root/packages/bridge/src/server",
    "B:\\~BUN\\root\\packages\\bridge\\src\\server",
    "b:/~bun/root/packages/bridge/src/server",
    "b:\\~bun\\root\\packages\\bridge\\src\\server",
    "B:/~BUN",
  ])("recognizes embedded directory %s", (dir) => {
    expect(isCompiledBinary(dir)).toBe(true);
  });

  test.each([
    "/home/dev/open-wemo/packages/bridge/src/server",
    "C:\\Users\\dev\\open-wemo\\packages\\bridge\\src\\server",
    "C:/dev/~BUN/open-wemo/packages/bridge/src/server",
    "B:/~bundle/open-wemo/packages/bridge/src/server",
    "/home/dev/$bunfs-project/packages/bridge/src/server",
  ])("recognizes filesystem directory %s", (dir) => {
    expect(isCompiledBinary(dir)).toBe(false);
  });
});

// Inspect the map as source; the packaged CORE suite checks the actual asset bytes.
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
