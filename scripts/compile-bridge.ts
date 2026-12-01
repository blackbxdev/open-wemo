import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BRIDGE_DIR, runTool } from "./artifacts";

const MAC_ARM_TRAY_SOURCE =
  "github.com/felixhao28/systray-portable@v0.0.0-20210915103552-6eddc917bf39";

function buildMacArmTray(stage: string) {
  // systray2 2.1.4 ships an Intel-only helper. Build the same protocol from
  // pinned upstream source with the macOS SDK so this release needs no Rosetta.
  if (process.platform !== "darwin") {
    throw new Error("Building for Apple Silicon requires macOS, Xcode command-line tools, and Go");
  }
  const source = JSON.parse(
    runTool(["go", "mod", "download", "-json", MAC_ARM_TRAY_SOURCE], stage)
  );
  const helper = join(stage, "tray_darwin_release");
  const build = Bun.spawnSync(
    ["go", "build", "-mod=readonly", "-ldflags=-s -w", "-o", helper, "."],
    {
      cwd: source.Dir,
      env: { ...process.env, GOWORK: "off", GOOS: "darwin", GOARCH: "arm64", CGO_ENABLED: "1" },
      stdout: "inherit",
      stderr: "inherit",
    }
  );
  if (build.exitCode !== 0) throw new Error("Could not build the native Apple Silicon tray helper");
  runTool(["lipo", "-verify_arch", "arm64", helper]);

  // Replace only the macOS file import for the arm64 target. Bun embeds it
  // like the npm assets, without modifying node_modules or adding a sidecar.
  const config = join(stage, "tsconfig.json");
  writeFileSync(
    config,
    JSON.stringify({
      extends: join(BRIDGE_DIR, "tsconfig.json"),
      compilerOptions: {
        baseUrl: BRIDGE_DIR,
        paths: { "systray2/traybin/tray_darwin_release": [helper] },
      },
    })
  );
  return { config, helper };
}

/** Compile the bridge, ensuring Apple Silicon builds contain the native tray helper. */
export function compileBridge(outfile: string, target?: string, flags: string[] = []): void {
  const output = resolve(BRIDGE_DIR, outfile);
  mkdirSync(dirname(output), { recursive: true });
  const macArm =
    target === "bun-darwin-arm64" ||
    (!target && process.platform === "darwin" && process.arch === "arm64");
  const stage = macArm ? mkdtempSync(join(dirname(output), ".tray-")) : undefined;
  try {
    const tray = stage ? buildMacArmTray(stage) : undefined;
    runTool(
      [
        process.execPath,
        "build",
        "src/main.ts",
        "--compile",
        ...(target ? [`--target=${target}`] : []),
        ...(tray ? [`--tsconfig-override=${tray.config}`] : []),
        ...flags,
        `--outfile=${output}`,
      ],
      BRIDGE_DIR
    );
    // A Rosetta-enabled CI runner can spawn an Intel helper. Check the actual bytes
    // in the output so a broken embed cannot silently pass the release build.
    if (tray && !readFileSync(output).includes(readFileSync(tray.helper))) {
      rmSync(output, { force: true });
      throw new Error("Compiled bridge is missing the native Apple Silicon tray helper");
    }
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [outfile, target] = process.argv.slice(2);
  if (!outfile) throw new Error("Usage: bun scripts/compile-bridge.ts <outfile> [target]");
  compileBridge(outfile, target);
}
