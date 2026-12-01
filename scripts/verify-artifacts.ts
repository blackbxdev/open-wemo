#!/usr/bin/env bun
/** Verify a release asset: bun scripts/verify-artifacts.ts <windows|mac|mac-intel|linux> */
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  MAC_BUNDLE,
  type Platform,
  ROOT_DIR,
  VERSION,
  WINDOWS_EXE,
  isPlatform,
  releasePath,
  runTool,
} from "./artifacts";

function checkFile(path: string, executable = false): void {
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size > 0, `Expected a nonempty regular file: ${path}`);
  if (executable) assert(stat.mode & 0o100, `Missing execute permission: ${path}`);
}

async function header(path: string, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.from(
    await Bun.file(path)
      .slice(start, start + length)
      .arrayBuffer()
  );
  assert.equal(bytes.length, length, `Truncated header: ${path}`);
  return bytes;
}

async function verify(platform: Platform): Promise<void> {
  const relative = releasePath(platform);
  const artifact = resolve(ROOT_DIR, relative);
  checkFile(artifact, platform === "linux");

  if (platform === "linux") {
    const elf = await header(artifact, 0, 20);
    assert.equal(elf.subarray(0, 6).toString("hex"), "7f454c460201", "Expected 64-bit LE ELF");
    assert.equal(elf.readUInt16LE(18), 0x3e, "Expected x86-64 ELF");
    console.log(`Verified ${relative}: x86-64 ELF, executable`);
  } else {
    assert.equal((await header(artifact, 0, 4)).toString("hex"), "504b0304", "Expected ZIP");
    const dir = mkdtempSync(join(tmpdir(), "open-wemo-verify-"));
    try {
      if (process.platform === "win32") {
        runTool(["tar.exe", "-xf", artifact, "-C", dir]);
      } else {
        runTool(["unzip", "-q", artifact, "-d", dir]);
      }
      if (platform === "windows") {
        assert.deepEqual(
          readdirSync(dir),
          [WINDOWS_EXE],
          `Expected only ${WINDOWS_EXE} at ZIP root`
        );
        const exe = join(dir, WINDOWS_EXE);
        checkFile(exe);
        const dos = await header(exe, 0, 64);
        assert.equal(dos.toString("ascii", 0, 2), "MZ", "Expected a Windows executable");
        const pe = await header(exe, dos.readUInt32LE(60), 6);
        assert.equal(pe.toString("hex"), "504500006486", "Expected x64 PE executable");
        console.log(`Verified ${relative}: ZIP with x64 ${WINDOWS_EXE}`);
      } else {
        assert.deepEqual(readdirSync(dir), [MAC_BUNDLE], `Expected ${MAC_BUNDLE} at ZIP root`);
        const contents = join(dir, MAC_BUNDLE, "Contents");
        const exe = join(contents, "MacOS", "open-wemo");
        const plist = join(contents, "Info.plist");
        checkFile(exe, true);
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
          ]);
          assert.equal(actual, expected, `Unexpected ${key} in Info.plist`);
        }
        const arch = platform === "mac" ? "arm64" : "x86_64";
        assert.equal(runTool(["lipo", "-archs", exe]), arch, "Wrong macOS executable architecture");
        console.log(`Verified ${relative}: ${MAC_BUNDLE} with Info.plist and ${arch} executable`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `artifact=${relative}\n`);
  }
}

const [platform, ...extra] = process.argv.slice(2);
if (!isPlatform(platform) || extra.length) {
  console.error("Usage: bun scripts/verify-artifacts.ts <windows|mac|mac-intel|linux>");
  process.exit(1);
}
try {
  await verify(platform);
} catch (error) {
  console.error(`Verification failed for ${releasePath(platform)}: ${error}`);
  process.exit(1);
}
