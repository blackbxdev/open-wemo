import { test as base, expect } from "@playwright/test";
import { type DeviceKind, type DeviceState, MockWemo } from "./mock-wemo";

type SavedDevice = { id: string; name: string; mock: MockWemo };

export const test = base.extend<{
  deviceFactory: (kind: DeviceKind, initial?: DeviceState) => Promise<SavedDevice>;
  openPwa: () => Promise<void>;
}>({
  context: async ({ context, baseURL }, use) => {
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort()
    );
    await use(context);
  },
  deviceFactory: async ({ request }, use) => {
    let mock: MockWemo | undefined;
    let savedId: string | undefined;
    try {
      await use(async (kind, initial = { power: 1, brightness: 45 }) => {
        if (mock) throw new Error("Use one device per test (devices share the loopback host)");
        mock = new MockWemo(kind, initial);
        const response = await request.post("/api/devices", {
          data: { host: mock.url.hostname, port: Number(mock.url.port), name: mock.name },
        });
        await expect(response).toBeOK();
        const { device } = await response.json();
        savedId = device.id;
        expect(device).toMatchObject({ name: mock.name, deviceType: kind });
        expect(mock.setupReads).toBeGreaterThan(0);
        return { id: device.id, name: mock.name, mock };
      });
    } finally {
      try {
        if (savedId)
          await expect(
            await request.delete(`/api/devices/${encodeURIComponent(savedId)}`)
          ).toBeOK();
      } finally {
        await mock?.stop();
      }
    }
  },
  openPwa: async ({ page }, use) => {
    await use(async () => {
      const response = await page.goto("/");
      expect(response?.status(), "PWA document HTTP status").toBe(200);
      await expect(page.locator("#initial-loading")).toBeHidden();
      const install = page.getByRole("dialog", { name: "Install Open Wemo" });
      if (await install.isVisible()) {
        await install.getByRole("button", { name: "Maybe later" }).click();
        await expect(install).toBeHidden();
      }
    });
  },
});

export { expect };
