import { constants } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import bridgePackage from "../../packages/bridge/package.json";
import { BRIDGE_ORIGIN, BRIDGE_PORT, target } from "./target";

const root = resolve(import.meta.dir, "../..");
const { suffix, browser } = target();
const artifact = join(
  root,
  "packages",
  "bridge",
  "dist",
  `open-wemo-${bridgePackage.version}-${suffix}`
);
const windows = process.platform === "win32";

async function waitForBridge(child: Bun.Subprocess) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Packaged bridge exited before readiness: ${child.exitCode ?? child.signalCode}`
      );
    }
    const response = await fetch(`${BRIDGE_ORIGIN}/api/health`, {
      signal: AbortSignal.timeout(1000),
      redirect: "error",
    }).catch(() => null);
    if (response?.ok && (await response.json()).status === "ok") return;
    await Bun.sleep(100);
  }
  throw new Error(`Packaged bridge did not become healthy at ${BRIDGE_ORIGIN} within 30s`);
}

async function stop(child: Bun.Subprocess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) {
    // The GUI build can own a tray helper process. Limit cleanup to this test's PID tree.
    const killer = Bun.spawn(["taskkill.exe", "/PID", String(child.pid), "/T", "/F"]);
    await killer.exited;
  } else {
    child.kill("SIGTERM");
    const exit = await Promise.race([child.exited, Bun.sleep(2000).then(() => null)]);
    if (exit !== null) return;
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await child.exited;
}

async function run() {
  await rm(join(import.meta.dir, "output"), { recursive: true, force: true });
  await access(artifact, constants.R_OK).catch((cause) => {
    throw new Error(`Build the packaged binary first: ${artifact}`, { cause });
  });
  try {
    const probe = Bun.serve({
      hostname: "0.0.0.0",
      port: BRIDGE_PORT,
      fetch: () => new Response(),
    });
    await probe.stop(true);
  } catch (cause) {
    throw new Error(`Port ${BRIDGE_PORT} must be free before running packaged E2E`, { cause });
  }

  const home = await mkdtemp(join(tmpdir(), "openwemo-e2e-"));
  let bridge: Bun.Subprocess | undefined;
  let playwright: Bun.Subprocess | undefined;
  let interrupted = false;
  const interrupt = () => {
    // Let Playwright terminate its own workers; finally stops the bridge (including its tray).
    interrupted = true;
    playwright?.kill("SIGINT");
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const localAppData = join(home, "AppData", "Local");
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      DISPLAY: "",
      WAYLAND_DISPLAY: "",
      ...(windows
        ? {
            USERPROFILE: home,
            LOCALAPPDATA: localAppData,
            APPDATA: join(home, "AppData", "Roaming"),
          }
        : {}),
    };
    // Use the app's install location in the isolated profile to avoid a detached self-relaunch.
    const installed = windows
      ? join(localAppData, "Open Wemo", "open-wemo.exe")
      : join(home, process.platform === "darwin" ? "Applications" : ".local/bin", "open-wemo");
    await mkdir(dirname(installed), { recursive: true });
    await copyFile(artifact, installed);
    if (!windows) await chmod(installed, 0o700);
    bridge = Bun.spawn([installed], { cwd: home, env, stdout: "inherit", stderr: "inherit" });
    await waitForBridge(bridge);
    if (interrupted) return 130;
    console.log(
      `Packaged bridge ${suffix} ready at ${BRIDGE_ORIGIN}; Playwright project: ${browser}`
    );

    playwright = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        require.resolve("@playwright/test/cli"),
        "test",
        "--config",
        join(import.meta.dir, "playwright.config.ts"),
        ...process.argv.slice(2),
      ],
      { cwd: root, stdout: "inherit", stderr: "inherit" }
    );
    const exitCode = await playwright.exited;
    return interrupted ? 130 : exitCode;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await stop(bridge);
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

process.exitCode = await run();
