#!/usr/bin/env bun
/** Combine the manifests downloaded from the release matrix. */
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PLATFORMS, isPlatform, manifestPath, releasePath } from "./artifacts";
import { readManifest, verifyChecksum } from "./checksums";

export async function combineManifests(artifactRoot: string): Promise<string[]> {
  const name = basename(manifestPath());
  const lines: string[] = [];
  const assets: string[] = [];
  for (const platform of Object.keys(PLATFORMS).filter(isPlatform)) {
    const dir = join(artifactRoot, platform);
    const artifact = join(dir, basename(releasePath(platform)));
    const manifest = await readManifest(join(dir, name));
    assert.equal(manifest.size, 1, `Expected one SHA-256 manifest entry for ${platform}`);
    lines.push(await verifyChecksum(artifact, manifest));
    assets.push(artifact);
  }
  const combined = join(artifactRoot, name);
  writeFileSync(combined, `${lines.join("\n")}\n`);
  return [...assets, combined];
}

if (import.meta.main) {
  const [artifactRoot, ...extra] = process.argv.slice(2);
  if (!artifactRoot || extra.length) {
    console.error("Usage: bun scripts/combine-manifests.ts <downloaded-artifacts-dir>");
    process.exit(1);
  }
  try {
    const files = await combineManifests(artifactRoot);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `files<<EOF\n${files.join("\n")}\nEOF\n`);
    }
    console.log(`Combined verified SHA-256 manifests: ${files.at(-1)}`);
  } catch (error) {
    console.error(`Could not combine SHA-256 manifests: ${error}`);
    process.exit(1);
  }
}
