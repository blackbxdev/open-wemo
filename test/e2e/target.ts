export const BRIDGE_PORT = 51515;
export const BRIDGE_ORIGIN = `http://127.0.0.1:${BRIDGE_PORT}`;

export function target() {
  switch (process.platform) {
    case "win32":
      return { suffix: "win.exe", browser: "msedge" } as const;
    case "darwin":
      return { suffix: process.arch === "arm64" ? "mac" : "mac-intel", browser: "webkit" } as const;
    case "linux":
      return { suffix: "linux", browser: "chromium" } as const;
    default:
      throw new Error(`No packaged E2E target for ${process.platform}`);
  }
}
