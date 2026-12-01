import { join, resolve } from "node:path";
import bridgePackage from "../packages/bridge/package.json";

export const ROOT_DIR = resolve(import.meta.dir, "..");
export const BRIDGE_DIR = join(ROOT_DIR, "packages/bridge");
export const DIST_DIR = join(BRIDGE_DIR, "dist");
export const VERSION = bridgePackage.version;
export const MAC_BUNDLE = "Open Wemo.app";
export const WINDOWS_EXE = "open-wemo.exe";

export const PLATFORMS = {
  windows: { target: "bun-windows-x64", binarySuffix: "win.exe", releaseSuffix: "windows-x64.zip" },
  mac: { target: "bun-darwin-arm64", binarySuffix: "mac", releaseSuffix: "macos-arm64.zip" },
  "mac-intel": {
    target: "bun-darwin-x64",
    binarySuffix: "mac-intel",
    releaseSuffix: "macos-x64.zip",
  },
  linux: { target: "bun-linux-x64", binarySuffix: "linux", releaseSuffix: "linux-x64" },
} as const;

export type Platform = keyof typeof PLATFORMS;

export function isPlatform(value: string | undefined): value is Platform {
  return value !== undefined && Object.hasOwn(PLATFORMS, value);
}

export function binaryName(platform: Platform): string {
  return `open-wemo-${VERSION}-${PLATFORMS[platform].binarySuffix}`;
}

// Use forward slashes for the upload-artifact action, even on Windows.
export function releasePath(platform: Platform): string {
  return `packages/bridge/dist/release/open-wemo-${VERSION}-${PLATFORMS[platform].releaseSuffix}`;
}

export function manifestPath(): string {
  return `packages/bridge/dist/release/checksums-${VERSION}.sha256`;
}

export function runTool(command: [string, ...string[]], cwd?: string): string {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed:\n${result.stderr}${result.stdout}`);
  }
  return result.stdout.toString();
}
