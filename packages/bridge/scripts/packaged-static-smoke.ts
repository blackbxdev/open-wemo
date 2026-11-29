import { Hono } from "hono";
/**
 * Minimal compiled entry used by packaged-startup.e2e.ts.
 * Starts a static-only server so the test can GET embedded PWA files
 * without launching the tray app or Matter stack.
 */
import { initStaticFiles, staticFileMiddleware } from "../src/server/static";

await initStaticFiles();
const app = new Hono();
app.use("/*", staticFileMiddleware());
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: app.fetch,
});
console.log(`READY http://127.0.0.1:${server.port}`);
