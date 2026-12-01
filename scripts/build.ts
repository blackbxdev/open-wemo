#!/usr/bin/env bun
/** Build and package Open Wemo: bun scripts/build.ts [windows|mac|mac-intel|linux|all] */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  BRIDGE_DIR,
  DIST_DIR,
  MAC_BUNDLE,
  PLATFORMS,
  type Platform,
  ROOT_DIR,
  VERSION,
  WINDOWS_EXE,
  binaryName,
  isPlatform,
  releasePath,
  runTool,
} from "./artifacts";

/** Finds Visual Studio's editbin to hide the Windows console after the icon is added. */
function findEditBin(): string | undefined {
  const vsBasePaths = [
    "C:/Program Files/Microsoft Visual Studio/2022",
    "C:/Program Files (x86)/Microsoft Visual Studio/2022",
    "C:/Program Files/Microsoft Visual Studio/2019",
    "C:/Program Files (x86)/Microsoft Visual Studio/2019",
  ];
  for (const basePath of vsBasePaths) {
    for (const edition of ["Enterprise", "Professional", "Community", "BuildTools"]) {
      const vcToolsPath = join(basePath, edition, "VC/Tools/MSVC");
      if (!existsSync(vcToolsPath)) continue;
      for (const version of readdirSync(vcToolsPath).reverse()) {
        const editbin = join(vcToolsPath, version, "bin/Hostx64/x64/editbin.exe");
        if (existsSync(editbin)) return editbin;
      }
    }
  }
}

function patchWindowsSubsystem(exe: string): void {
  try {
    const editbin = findEditBin();
    if (!editbin) {
      console.warn("editbin not found - console window will be visible");
      return;
    }
    runTool([editbin, "/SUBSYSTEM:WINDOWS", exe]);
    console.log("Patched to hide console window");
  } catch (error) {
    console.warn("Could not patch Windows subsystem:", error);
  }
}

function packageArtifact(platform: Platform, binary: string, output: string): void {
  const stage = mkdtempSync(join(DIST_DIR, ".package-"));
  const artifact = join(stage, basename(output));
  try {
    if (platform === "linux") {
      copyFileSync(binary, artifact);
      chmodSync(artifact, 0o755);
    } else if (platform === "windows") {
      copyFileSync(binary, join(stage, WINDOWS_EXE));
      // The Windows runner's tar.exe is bsdtar and can write ZIPs directly.
      let tar = "bsdtar";
      if (process.platform === "win32") tar = "tar.exe";
      if (process.platform === "darwin") tar = "/usr/bin/tar";
      runTool([tar, "--format=zip", "-cf", artifact, WINDOWS_EXE], stage);
    } else {
      const bundle = join(stage, MAC_BUNDLE);
      const contents = join(bundle, "Contents");
      const executable = join(contents, "MacOS", "open-wemo");
      mkdirSync(dirname(executable), { recursive: true });
      copyFileSync(binary, executable);
      chmodSync(executable, 0o755);
      writeFileSync(
        join(contents, "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Open Wemo</string>
  <key>CFBundleDisplayName</key><string>Open Wemo</string>
  <key>CFBundleIdentifier</key><string>dev.blackbx.open-wemo</string>
  <key>CFBundleExecutable</key><string>open-wemo</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`
      );
      // Keep the .app and its executable mode intact in the ZIP.
      runTool(["ditto", "-c", "-k", "--norsrc", "--keepParent", bundle, artifact]);
    }
    renameSync(artifact, output);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function build(platforms: Platform[]): void {
  const releaseDir = join(DIST_DIR, "release");
  mkdirSync(releaseDir, { recursive: true });
  const checksumPath = join(releaseDir, `checksums-${VERSION}.sha256`);
  rmSync(checksumPath, { force: true });
  const checksums: string[] = [];
  for (const platform of platforms) {
    const rawName = binaryName(platform);
    const binary = join(DIST_DIR, rawName);
    const artifact = resolve(ROOT_DIR, releasePath(platform));
    const { target } = PLATFORMS[platform];
    const windowsHost = platform === "windows" && process.platform === "win32";
    rmSync(binary, { force: true });
    rmSync(artifact, { force: true });
    console.log(`Building ${platform} (${target}) -> ${rawName}`);
    runTool(
      [
        process.execPath,
        "build",
        "src/main.ts",
        "--compile",
        `--target=${target}`,
        // The icon flag only works on Windows with a path relative to the build cwd.
        // It conflicts with --windows-hide-console, so use editbin separately.
        ...(windowsHost ? ["--windows-icon=assets/icon.ico"] : []),
        `--outfile=dist/${rawName}`,
      ],
      BRIDGE_DIR
    );
    if (windowsHost) patchWindowsSubsystem(binary);
    packageArtifact(platform, binary, artifact);
    const hash = createHash("sha256").update(readFileSync(artifact)).digest("hex");
    checksums.push(`${hash}  ${basename(artifact)}`);
    console.log(`Packaged ${releasePath(platform)}`);
  }
  writeFileSync(checksumPath, `${checksums.join("\n")}\n`);
  console.log(`Wrote checksums-${VERSION}.sha256 for ${checksums.length} release artifact(s)`);
}

const args = process.argv.slice(2);
const all = args.length === 0 || (args.length === 1 && args[0] === "all");
const platforms = (all ? Object.keys(PLATFORMS) : args).filter(isPlatform);
if (!all && platforms.length !== args.length) {
  console.error(`Expected a platform (${Object.keys(PLATFORMS).join(", ")}) or all`);
  process.exit(1);
}
try {
  build(platforms);
} catch (error) {
  console.error(error);
  process.exit(1);
}
