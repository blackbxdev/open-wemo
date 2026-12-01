import { resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "./fixtures";

async function embeddedPaths() {
  // Read the production map without importing the server or copying a list that can drift.
  const file = resolve(import.meta.dir, "../../packages/bridge/src/server/static.ts");
  const source = ts.createSourceFile(file, await Bun.file(file).text(), ts.ScriptTarget.Latest);
  const map = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((node) => [...node.declarationList.declarations])
    .find((node) => ts.isIdentifier(node.name) && node.name.text === "EMBEDDED_FILES")?.initializer;
  if (!map || !ts.isObjectLiteralExpression(map) || map.properties.length === 0) {
    throw new Error("Could not read a nonempty EMBEDDED_FILES map from static.ts");
  }
  return map.properties.map((entry) => {
    if (
      !ts.isPropertyAssignment(entry) ||
      !ts.isStringLiteral(entry.name) ||
      !entry.name.text.startsWith("/")
    ) {
      throw new Error(`Unrecognized EMBEDDED_FILES entry: ${entry.getText(source)}`);
    }
    return entry.name.text;
  });
}

test("packaged PWA leaves Loading and serves all requested embedded assets", async ({
  browser,
  baseURL,
  page,
  deviceFactory,
  openPwa,
}) => {
  const { name } = await deviceFactory("Switch");
  const assets: { path: string; status: number }[] = [];
  const failures: string[] = [];
  const errors: string[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.origin === baseURL && url.pathname !== "/" && !url.pathname.startsWith("/api/")) {
      assets.push({ path: url.pathname, status: response.status() });
    }
  });
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).origin === baseURL) failures.push(request.url());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await openPwa();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  expect(assets.map(({ path }) => path)).toEqual(
    expect.arrayContaining(["/css/style.css", "/js/app.js", "/js/brightness-activity.js"])
  );
  expect(assets.filter(({ status }) => status >= 400)).toEqual([]);
  expect(failures).toEqual([]);
  expect(errors).toEqual([]);
  console.log(
    `Browser ${browser.version()}: PWA left Loading; ${assets.length} asset responses, 0 HTTP 4xx/5xx, 0 first-party request failures, 0 page errors`
  );
});

test("every EMBEDDED_FILES path is served by the packaged binary", async ({ request }) => {
  const paths = await embeddedPaths();
  for (const path of paths) {
    const response = await request.get(path, { maxRedirects: 0 });
    try {
      expect(response.status(), path).toBe(200);
      const actual = await response.body();
      expect(actual.byteLength, `${path} must not be empty`).toBeGreaterThan(0);
      const source = await Bun.file(
        resolve(import.meta.dir, `../../packages/web${path}`)
      ).arrayBuffer();
      expect(actual.equals(Buffer.from(source)), `${path} must match the shipped web asset`).toBe(
        true
      );
    } finally {
      await response.dispose();
    }
  }
  console.log(`Embedded assets: ${paths.length}/${paths.length} HTTP 200 with matching bytes`);
});

test("the Switch toggles off and back on through real REST and SOAP", async ({
  page,
  deviceFactory,
  openPwa,
}) => {
  const { id, name, mock } = await deviceFactory("Switch");
  await openPwa();
  const card = page.locator(".device-card").filter({ has: page.getByText(name, { exact: true }) });
  const toggle = card.getByRole("checkbox");
  await expect(toggle).toBeChecked();
  for (const power of [0, 1] as const) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === `/api/devices/${encodeURIComponent(id)}/toggle` &&
          res.request().method() === "POST"
      ),
      card.locator("label.toggle").click(),
    ]);
    expect(response.status(), "Switch toggle REST status").toBe(200);
    await expect(toggle).toBeEnabled();
    await expect(toggle).toBeChecked({ checked: power === 1 });
    expect(mock.state.power).toBe(power);
  }
  expect(mock.writes).toEqual([{ power: 0 }, { power: 1 }]);
  console.log("Switch On -> Off -> On: REST 200/200, SOAP SetBinaryState=0, SetBinaryState=1");
});
