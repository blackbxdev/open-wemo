#!/usr/bin/env bun
/** Verify a release asset: bun scripts/verify-artifacts.ts <windows|mac|mac-intel|linux> */
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  MAC_BUNDLE,
  PLATFORMS,
  type Platform,
  ROOT_DIR,
  VERSION,
  WINDOWS_EXE,
  isPlatform,
  manifestPath,
  releasePath,
  runTool,
} from "./artifacts";
import { readManifest, verifyChecksum } from "./checksums";
import { checkExecutableSize, header, verifyElf, verifyPe } from "./executable-headers";

function checkFile(path: string, executable = false): number {
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size > 0, `Expected a nonempty regular file: ${path}`);
  if (executable) assert(stat.mode & 0o100, `Missing execute permission: ${path}`);
  return stat.size;
}

function checkDirectory(path: string, entries: string[]): void {
  assert(lstatSync(path).isDirectory(), `Expected a directory: ${path}`);
  const actual = readdirSync(path).sort();
  assert.deepEqual(actual, entries, `Unexpected contents in ${path}`);
}

function verifyVersion(platform: Platform, exe: string): string {
  const host = process.platform === "win32" ? "windows" : process.platform;
  if (PLATFORMS[platform].target !== `bun-${host}-${process.arch}`) {
    return "--version skipped (non-native target)";
  }

  let result: Bun.SyncSubprocess<"pipe", "pipe">;
  try {
    result = Bun.spawnSync([exe, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
  } catch (cause) {
    throw new Error(`Could not execute ${exe} --version`, { cause });
  }
  assert.equal(
    result.exitCode,
    0,
    `${exe} --version failed (exit ${result.exitCode}): ${result.stderr}`
  );
  const expected = `Open Wemo Bridge v${VERSION}`;
  const output = result.stdout.toString().trim();
  assert.equal(
    output,
    expected,
    `Expected --version to print ${expected}; got ${JSON.stringify(output)}`
  );
  return `--version: ${output}`;
}

function verifyMacApp(dir: string, platform: "mac" | "mac-intel"): string {
  const bundle = join(dir, MAC_BUNDLE);
  const contents = join(bundle, "Contents");
  const macos = join(contents, "MacOS");
  const exe = join(macos, "open-wemo");
  const plist = join(contents, "Info.plist");
  checkDirectory(dir, [MAC_BUNDLE]);
  checkDirectory(bundle, ["Contents"]);
  checkDirectory(contents, ["Info.plist", "MacOS"]);
  checkDirectory(macos, ["open-wemo"]);
  checkExecutableSize(checkFile(exe, true));
  checkFile(plist);
  runTool(["plutil", "-lint", plist]);
  for (const [key, expected] of Object.entries({
    CFBundleName: "Open Wemo",
    CFBundleIdentifier: "dev.blackbx.open-wemo",
    CFBundleExecutable: "open-wemo",
    CFBundlePackageType: "APPL",
    CFBundleVersion: VERSION,
    CFBundleShortVersionString: VERSION,
  })) {
    const actual = runTool([
      "plutil",
      "-extract",
      key,
      "raw",
      "-expect",
      "string",
      "-o",
      "-",
      plist,
    ]).trim();
    assert.equal(actual, expected, `Unexpected ${key} in Info.plist`);
  }
  const arch = platform === "mac" ? "arm64" : "x86_64";
  assert.equal(
    runTool(["lipo", exe, "-archs"]).trim(),
    arch,
    "Wrong macOS executable architecture"
  );
  return `${MAC_BUNDLE} with Info.plist and ${arch} executable; ${verifyVersion(platform, exe)}`;
}

export async function verifyArtifact(
  platform: Platform,
  artifact: string,
  manifest: string
): Promise<string> {
  const size = checkFile(artifact, platform === "linux");
  await verifyChecksum(artifact, await readManifest(manifest));
  if (platform === "linux") {
    await verifyElf(artifact, size);
    return `x86-64 ELF, executable; ${verifyVersion(platform, resolve(artifact))}`;
  }

  assert.equal((await header(artifact, 0, 4)).toString("hex"), "504b0304", "Expected ZIP");
  const windowsHost = process.platform === "win32";
  if (platform === "windows") {
    // Check the archive itself; extraction can collapse duplicate or normalized names.
    const listing = runTool(
      windowsHost ? ["tar.exe", "-tf", artifact] : ["unzip", "-Z1", artifact]
    );
    assert(
      listing.replace(/\r?\n$/, "") === WINDOWS_EXE,
      `Expected exactly one ZIP entry (${WINDOWS_EXE}); found ${JSON.stringify(listing)}`
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "open-wemo-verify-"));
  try {
    runTool(
      windowsHost ? ["tar.exe", "-xf", artifact, "-C", dir] : ["unzip", "-q", artifact, "-d", dir]
    );
    if (platform === "windows") {
      checkDirectory(dir, [WINDOWS_EXE]);
      const exe = join(dir, WINDOWS_EXE);
      await verifyPe(exe, checkFile(exe));
      return `ZIP with x64 ${WINDOWS_EXE}; ${verifyVersion(platform, exe)}`;
    }
    return verifyMacApp(dir, platform);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [platform, ...extra] = process.argv.slice(2);
  if (!isPlatform(platform) || extra.length) {
    console.error("Usage: bun scripts/verify-artifacts.ts <windows|mac|mac-intel|linux>");
    process.exit(1);
  }
  const relative = releasePath(platform);
  const manifest = manifestPath();
  try {
    const summary = await verifyArtifact(
      platform,
      resolve(ROOT_DIR, relative),
      resolve(ROOT_DIR, manifest)
    );
    console.log(`Verified ${relative}: ${summary}; SHA-256 matches ${manifest}`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `artifact=${relative}\nmanifest=${manifest}\n`);
    }
  } catch (error) {
    console.error(`Verification failed for ${relative}: ${error}`);
    process.exit(1);
  }
}
