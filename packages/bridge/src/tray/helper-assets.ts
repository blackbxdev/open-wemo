import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import macHelper from "systray2/traybin/tray_darwin_release" with { type: "file" };
import linuxHelper from "systray2/traybin/tray_linux_release" with { type: "file" };
import windowsHelper from "systray2/traybin/tray_windows_release.exe" with { type: "file" };

const HELPERS = {
  darwin: ["tray_darwin_release", macHelper],
  linux: ["tray_linux_release", linuxHelper],
  win32: ["tray_windows_release.exe", windowsHelper],
} as const;

export async function extractTrayHelper() {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw new Error(`Unsupported tray platform: ${platform}`);
  }
  const [name, embeddedPath] = HELPERS[platform];
  const bytes = await Bun.file(embeddedPath)
    .arrayBuffer()
    .catch((cause) => {
      throw new Error(`Could not read tray helper ${name}`, { cause });
    });

  // The OS cannot spawn from Bun's virtual filesystem. Use a private directory per
  // process, not a persistent shared cache that may contain stale executable bytes.
  const dir = await mkdtemp(join(tmpdir(), "open-wemo-tray-"));
  const path = join(dir, name);
  const dispose = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(path, new Uint8Array(bytes), { flag: "wx", mode: 0o700 });
    if (platform !== "win32") await chmod(path, 0o700);
    return { path, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
