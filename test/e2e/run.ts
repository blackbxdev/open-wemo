import { constants } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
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
const playwrightArgs = process.argv.slice(2);
const defaultProject = playwrightArgs.some(
  (arg) => arg === "--project" || arg.startsWith("--project=")
)
  ? []
  : [`--project=${browser}`];

function requireRunning(child: Bun.Subprocess, phase: string) {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(
      `Packaged bridge PID ${child.pid} exited ${phase}: ${child.exitCode ?? child.signalCode}`
    );
  }
}

function captureBridgeOutput(bridge: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  let stdout = "";
  let stderr = "";
  const done = Promise.all([
    bridge.stdout.pipeThrough(new TextDecoderStream()).pipeTo(
      new WritableStream({
        write(chunk) {
          stdout += chunk;
          process.stdout.write(chunk);
        },
      })
    ),
    bridge.stderr.pipeThrough(new TextDecoderStream()).pipeTo(
      new WritableStream({
        write(chunk) {
          stderr += chunk;
          process.stderr.write(chunk);
        },
      })
    ),
  ]);
  return { logs: () => `${stdout}\n${stderr}`, done };
}

function assertNoTrayStartupError(logs: string) {
  const error = logs.match(/Unhandled rejection|Could not (?:read|launch) tray helper/i);
  if (error) throw new Error(`Packaged bridge output contains: ${error[0]}`);
}

async function waitForBridge(child: Bun.Subprocess, logs: () => string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    requireRunning(child, "before readiness");
    assertNoTrayStartupError(logs());
    if (!logs().includes("[Main] Open Wemo Bridge is ready!")) {
      await Bun.sleep(100);
      continue;
    }
    // Successful OS spawn proves extraction worked. The helper can still exit
    // without readiness on a CI host without a desktop or native tray libraries.
    if (!logs().includes("[Tray] Launched tray helper:")) {
      throw new Error("Packaged bridge reached readiness without launching its tray helper");
    }
    const response = await fetch(`${BRIDGE_ORIGIN}/api/health`, {
      signal: AbortSignal.timeout(1000),
      redirect: "error",
    }).catch(() => null);
    if (response?.ok) {
      const health = await response.json();
      if (health && typeof health === "object" && "status" in health && health.status === "ok") {
        console.log(
          "[Startup] Tray helper launched; no helper loading or unhandled rejection errors"
        );
        console.log(`[Startup] GET /api/health -> HTTP ${response.status} (status=ok)`);
        return;
      }
    }
    await Bun.sleep(100);
  }
  throw new Error(`Packaged bridge did not become healthy at ${BRIDGE_ORIGIN} within 30s`);
}

async function logStaticStartup() {
  // Log the first response without gating Playwright, so a static regression still gets artifacts.
  for (const path of ["/", "/js/app.js", "/setup"]) {
    try {
      const response = await fetch(`${BRIDGE_ORIGIN}${path}`, {
        signal: AbortSignal.timeout(1000),
        redirect: "manual",
      });
      console.log(`[Startup] GET ${path} -> HTTP ${response.status}`);
      await response.body?.cancel();
    } catch (error) {
      console.warn(`[Startup] GET ${path} failed: ${error}`);
    }
  }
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

async function removeTempHome(path: string) {
  // Retry explicitly: Bun 1.4.3's recursive rm does not honor maxRetries.
  for (let retry = 0; ; retry++) {
    try {
      await rm(path, { recursive: true, force: true });
      console.log("[Cleanup] Removed temporary home");
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (windows && (code === "EPERM" || code === "EBUSY") && retry < 5) {
        const delay = 100 * 2 ** retry;
        console.log(`[Cleanup] rm returned ${code}; retrying in ${delay} ms`);
        await Bun.sleep(delay);
        continue;
      }
      console.warn(`[Cleanup] Could not remove temporary home ${path}: ${error}`);
      return;
    }
  }
}

async function run() {
  await rm(join(import.meta.dir, "output"), { recursive: true, force: true });
  // Rebuild the target artifact first: a stale dist/ binary silently invalidates
  // every startup check below (version check, tray gate, health gate).
  const buildPlatform = {
    "win.exe": "windows",
    mac: "mac",
    "mac-intel": "mac-intel",
    linux: "linux",
  }[target().suffix];
  const build = Bun.spawnSync(["bun", "scripts/build.ts", buildPlatform], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) {
    throw new Error(`Packaged E2E build failed for platform ${buildPlatform}`);
  }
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

  let home = await mkdtemp(join(tmpdir(), "openwemo-e2e-"));
  let bridge: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let output: ReturnType<typeof captureBridgeOutput> | undefined;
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
    // Windows TEMP can contain an 8.3 alias (RUNNER~1). Match the long form of
    // process.execPath before deriving LOCALAPPDATA, which install.ts compares as a string.
    if (windows) home = await realpath(home);
    const localAppData = join(home, "AppData", "Local");
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      TMPDIR: home,
      DISPLAY: "",
      WAYLAND_DISPLAY: "",
      ...(windows
        ? {
            USERPROFILE: home,
            LOCALAPPDATA: localAppData,
            APPDATA: join(home, "AppData", "Roaming"),
            TEMP: home,
            TMP: home,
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
    bridge = Bun.spawn([installed], { cwd: home, env, stdout: "pipe", stderr: "pipe" });
    output = captureBridgeOutput(bridge);
    console.log(`Spawned packaged bridge as direct child PID ${bridge.pid}`);
    await waitForBridge(bridge, output.logs);
    const info = await fetch(`${BRIDGE_ORIGIN}/api`, {
      signal: AbortSignal.timeout(1000),
      redirect: "error",
    });
    if (!info.ok) throw new Error(`Packaged bridge GET /api returned HTTP ${info.status}`);
    const body = await info.json();
    const version =
      body && typeof body === "object" && "version" in body ? body.version : undefined;
    if (version !== bridgePackage.version) {
      throw new Error(
        `Packaged bridge GET /api reported version ${JSON.stringify(version)}; expected ${bridgePackage.version}`
      );
    }
    console.log(`[Startup] GET /api -> HTTP ${info.status} (version=${version})`);
    await logStaticStartup();
    if (interrupted) return 130;
    requireRunning(bridge, "before Playwright");
    console.log(`Packaged bridge ${suffix} ready at ${BRIDGE_ORIGIN}`);

    playwright = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        require.resolve("@playwright/test/cli"),
        "test",
        "--config",
        join(import.meta.dir, "playwright.config.ts"),
        ...defaultProject,
        ...playwrightArgs,
      ],
      { cwd: root, stdout: "inherit", stderr: "inherit" }
    );
    const exitCode = await playwright.exited;
    if (interrupted) return 130;
    requireRunning(bridge, "during Playwright");
    assertNoTrayStartupError(output.logs());
    console.log(`Packaged bridge PID ${bridge.pid} stayed running through Playwright`);
    return exitCode;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await stop(bridge);
    await output?.done;
    if (bridge) console.log(`[Cleanup] Packaged bridge PID ${bridge.pid} exited`);
    await removeTempHome(home);
  }
}

process.exitCode = await run();
