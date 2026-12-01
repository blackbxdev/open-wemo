import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename } from "node:path";

export async function checksumEntry(artifact: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(artifact)) hash.update(chunk);
  return `${hash.digest("hex")}  ${basename(artifact)}`;
}

export async function readManifest(path: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  for (const line of (await Bun.file(path).text()).trimEnd().split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) {2}([a-zA-Z0-9._-]+)$/.exec(line);
    assert(match?.[2], `Invalid SHA-256 manifest line in ${path}: ${line}`);
    const name = match[2];
    assert(!entries.has(name), `Duplicate SHA-256 manifest entry for ${name}`);
    entries.set(name, line);
  }
  return entries;
}

export async function verifyChecksum(
  artifact: string,
  manifest: Map<string, string>
): Promise<string> {
  const name = basename(artifact);
  const expected = manifest.get(name);
  assert(expected, `Missing SHA-256 manifest entry for ${name}`);
  const actual = await checksumEntry(artifact);
  assert(
    actual === expected,
    `SHA-256 mismatch for ${name}: expected ${expected.slice(0, 64)}, got ${actual.slice(0, 64)}`
  );
  return expected;
}
