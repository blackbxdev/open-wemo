import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  MAC_BUNDLE,
  PLATFORMS,
  type Platform,
  WINDOWS_EXE,
  isPlatform,
  manifestPath,
  releasePath,
} from "./artifacts";
import { checksumEntry } from "./checksums";
import { combineManifests } from "./combine-manifests";
import { verifyArtifact } from "./verify-artifacts";

function elf(): Buffer {
  const bin = Buffer.alloc(8192);
  bin.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bin.writeUInt16LE(0x3e, 18);
  bin.writeBigUInt64LE(64n, 32); // Program table
  bin.writeBigUInt64LE(128n, 40); // Section table
  bin.writeUInt16LE(64, 52);
  bin.writeUInt16LE(56, 54);
  bin.writeUInt16LE(1, 56);
  bin.writeUInt16LE(64, 58);
  bin.writeUInt16LE(3, 60);
  bin.writeUInt32LE(1, 64); // PT_LOAD
  bin.writeBigUInt64LE(4096n, 64 + 8);
  bin.writeBigUInt64LE(4096n, 64 + 32);
  bin.writeUInt32LE(1, 192 + 4); // SHT_PROGBITS
  bin.writeBigUInt64LE(4096n, 192 + 24);
  bin.writeBigUInt64LE(4096n, 192 + 32);
  bin.writeUInt32LE(8, 256 + 4); // SHT_NOBITS is not file-backed
  bin.writeBigUInt64LE(8192n, 256 + 24);
  bin.writeBigUInt64LE(4096n, 256 + 32);
  return bin;
}

const peSectionOffset = 64 + 24 + 240;

function pe(): Buffer {
  const bin = Buffer.alloc(8192);
  bin.write("MZ");
  bin.writeUInt32LE(64, 60);
  bin.set([0x50, 0x45, 0, 0, 0x64, 0x86], 64);
  bin.writeUInt16LE(1, 64 + 6); // Section count
  bin.writeUInt16LE(240, 64 + 20); // Optional header size
  bin.writeUInt16LE(0x20b, 64 + 24);
  bin.writeUInt32LE(512, 64 + 24 + 60); // SizeOfHeaders
  bin.writeUInt32LE(4096, peSectionOffset + 16); // SizeOfRawData
  bin.writeUInt32LE(4096, peSectionOffset + 20); // PointerToRawData
  return bin;
}

// Small stored ZIPs keep the fixtures independent of optional ZIP writer tools.
function zip(entries: [string, Buffer][]): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const filename = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(Bun.hash.crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    locals.push(local, filename, data);
    directory.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, index, end]);
}

let dir: string;
let manifest: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "open-wemo-artifacts-test-"));
  manifest = join(dir, basename(manifestPath()));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function stage(platform: Platform, bin: Buffer): Promise<string> {
  const artifact = join(dir, basename(releasePath(platform)));
  writeFileSync(artifact, bin);
  if (platform === "linux") chmodSync(artifact, 0o755);
  writeFileSync(manifest, `${await checksumEntry(artifact)}\n`);
  return artifact;
}

// These fixtures require the POSIX executable bit checked by the Linux verifier.
const linuxTest = test.skipIf(process.platform === "win32");

linuxTest("checks a complete ELF and requires a runnable file on Linux x64", async () => {
  const artifact = await stage("linux", elf());
  const verification = verifyArtifact("linux", artifact, manifest);
  // Only the headers are valid: a native host must try to execute the file and fail.
  if (process.platform === "linux" && process.arch === "x64") {
    await expect(verification).rejects.toThrow("--version");
  } else {
    expect(await verification).toContain("x86-64 ELF, executable; --version skipped");
  }
});

linuxTest("rejects an executable below the minimum size even with a matching hash", async () => {
  const artifact = await stage("linux", elf().subarray(0, 128));
  await expect(verifyArtifact("linux", artifact, manifest)).rejects.toThrow(
    "smaller than 4096 bytes"
  );
});

linuxTest("rejects truncated ELF referenced data even with a matching hash", async () => {
  const artifact = await stage("linux", elf().subarray(0, 8191));
  await expect(verifyArtifact("linux", artifact, manifest)).rejects.toThrow(
    "ELF segment 0 file range exceeds file size"
  );
});

linuxTest.each([
  [32, "ELF program table"],
  [40, "ELF section table"],
  [192 + 24, "ELF section 1 file range"],
] as const)("rejects out-of-bounds ELF field at offset %d", async (offset, reason) => {
  const bin = elf();
  bin.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, offset);
  const artifact = await stage("linux", bin);
  await expect(verifyArtifact("linux", artifact, manifest)).rejects.toThrow(
    `${reason} exceeds file size`
  );
});

linuxTest("rejects a hash mismatch", async () => {
  const bin = elf();
  const artifact = await stage("linux", bin);
  bin.writeUInt8(1, bin.length - 1);
  writeFileSync(artifact, bin);
  await expect(verifyArtifact("linux", artifact, manifest)).rejects.toThrow("SHA-256 mismatch");
});

linuxTest("rejects a missing manifest entry", async () => {
  const artifact = await stage("linux", elf());
  writeFileSync(manifest, `${"0".repeat(64)}  another-file\n`);
  await expect(verifyArtifact("linux", artifact, manifest)).rejects.toThrow(
    "Missing SHA-256 manifest entry"
  );
});

test("checks a Windows ZIP and requires a runnable PE on Windows x64", async () => {
  const artifact = await stage("windows", zip([[WINDOWS_EXE, pe()]]));
  const verification = verifyArtifact("windows", artifact, manifest);
  if (process.platform === "win32" && process.arch === "x64") {
    await expect(verification).rejects.toThrow("--version");
  } else {
    expect(await verification).toContain(`x64 ${WINDOWS_EXE}; --version skipped`);
  }
});

test("rejects truncated PE data inside a ZIP with a matching hash", async () => {
  const artifact = await stage("windows", zip([[WINDOWS_EXE, pe().subarray(0, 8191)]]));
  await expect(verifyArtifact("windows", artifact, manifest)).rejects.toThrow(
    "PE section 0 raw data range exceeds file size"
  );
});

test("rejects a PE section table outside the extracted file", async () => {
  const bin = pe();
  bin.writeUInt16LE(bin.length, 64 + 20);
  const artifact = await stage("windows", zip([[WINDOWS_EXE, bin]]));
  await expect(verifyArtifact("windows", artifact, manifest)).rejects.toThrow(
    "PE section table exceeds file size"
  );
});

test.each(["extra.txt", WINDOWS_EXE])(
  "rejects an additional Windows ZIP entry: %s",
  async (name) => {
    const artifact = await stage(
      "windows",
      zip([
        [WINDOWS_EXE, pe()],
        [name, Buffer.from("extra")],
      ])
    );
    await expect(verifyArtifact("windows", artifact, manifest)).rejects.toThrow(
      "Expected exactly one ZIP entry"
    );
  }
);

test("rejects unexpected content nested in the macOS app before checking the binary", async () => {
  const contents = `${MAC_BUNDLE}/Contents`;
  const artifact = await stage(
    "mac",
    zip([
      [`${contents}/Info.plist`, Buffer.from("plist")],
      [`${contents}/MacOS/open-wemo`, Buffer.from("executable")],
      [`${contents}/MacOS/extra.txt`, Buffer.from("extra")],
    ])
  );
  await expect(verifyArtifact("mac", artifact, manifest)).rejects.toThrow("Unexpected contents");
});

async function stageDownloads(): Promise<string[]> {
  const assets: string[] = [];
  for (const platform of Object.keys(PLATFORMS).filter(isPlatform)) {
    const download = join(dir, platform);
    mkdirSync(download);
    const asset = join(download, basename(releasePath(platform)));
    writeFileSync(asset, platform);
    writeFileSync(join(download, basename(manifest)), `${await checksumEntry(asset)}\n`);
    assets.push(asset);
  }
  return assets;
}

test("combines only the verified matrix entries and includes the manifest in the upload list", async () => {
  const assets = await stageDownloads();
  writeFileSync(join(dir, "linux", "not-a-release-asset"), "extra");
  expect(await combineManifests(dir)).toEqual([...assets, manifest]);
  expect(await Bun.file(manifest).text()).toBe(
    `${(await Promise.all(assets.map(checksumEntry))).join("\n")}\n`
  );
});

test("does not produce a combined manifest if a downloaded asset no longer matches", async () => {
  await stageDownloads();
  writeFileSync(join(dir, "linux", basename(releasePath("linux"))), "changed");
  await expect(combineManifests(dir)).rejects.toThrow("SHA-256 mismatch");
  expect(await Bun.file(manifest).exists()).toBe(false);
});
