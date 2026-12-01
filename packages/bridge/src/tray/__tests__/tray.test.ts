import { expect, spyOn, test } from "bun:test";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { extractTrayHelper } from "../helper-assets";
import { AppTray } from "../index";

test("extracts the platform's executable and removes it on disposal", async () => {
  const helper = await extractTrayHelper();
  try {
    const name = {
      win32: "tray_windows_release.exe",
      linux: "tray_linux_release",
      darwin: "tray_darwin_release",
    }[process.platform as "win32" | "linux" | "darwin"];
    expect(basename(helper.path)).toBe(name);
    const header = new Uint8Array(await Bun.file(helper.path).slice(0, 4).arrayBuffer());
    expect([...header]).toEqual(
      process.platform === "win32"
        ? [0x4d, 0x5a, 0x90, 0]
        : process.platform === "darwin"
          ? [0xcf, 0xfa, 0xed, 0xfe]
          : [0x7f, 0x45, 0x4c, 0x46]
    );
    if (process.platform !== "win32") expect((await stat(helper.path)).mode & 0o777).toBe(0o700);
  } finally {
    await helper.dispose();
  }
  await expect(access(helper.path)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a missing executable warns without rejecting tray startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "open-wemo-tray-test-"));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const tray = new AppTray({}, async () => ({
    path: join(dir, "missing.exe"),
    dispose: () => rm(dir, { recursive: true, force: true }),
  }));
  try {
    await tray.create([]);
    expect(tray.isActive()).toBe(false);
    expect(tray.getState()).toBe("idle");
    expect(warn).toHaveBeenCalledWith(
      "[Tray] System tray unavailable; bridge will continue without it:",
      expect.any(Error)
    );
    await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
    // Bun's test runner fails the test if a separate promise rejects unhandled.
    await Bun.sleep(0);
  } finally {
    warn.mockRestore();
    await tray.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("shutdown waits for in-flight extraction and disposes without launching the helper", async () => {
  const extracting = Promise.withResolvers<void>();
  const extracted = Promise.withResolvers<Awaited<ReturnType<typeof extractTrayHelper>>>();
  let disposed = false;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const tray = new AppTray({}, () => {
    extracting.resolve();
    return extracted.promise;
  });
  try {
    const started = tray.create([]);
    await extracting.promise;
    const stopped = tray.destroy().then(() => expect(disposed).toBe(true));
    extracted.resolve({
      path: "not-an-executable-path",
      dispose: async () => {
        disposed = true;
      },
    });
    await Promise.all([started, stopped]);
    expect(tray.isActive()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});
