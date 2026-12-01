import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const list = "/api/devices?includeState=true";
const refreshButton = (page: Page) => page.getByRole("button", { name: "Refresh devices" });
const card = (page: Page, name: string) =>
  page.locator(".device-card").filter({ has: page.getByText(name, { exact: true }) });
const status = (page: Page, name: string) => card(page, name).locator(".device-status");

async function setRefreshInterval(page: Page, interval: number) {
  await page.addInitScript((refreshInterval) => {
    localStorage.setItem("open-wemo-settings", JSON.stringify({ refreshInterval }));
  }, interval);
}

async function refresh(page: Page) {
  await refreshButton(page).click();
  await expect(refreshButton(page)).toBeEnabled();
}

async function cached(page: Page, id: string) {
  return page.evaluate((id) => {
    const cache = JSON.parse(localStorage.getItem("open-wemo-devices-cache") ?? "null");
    return cache.devices.find((device: { id: string }) => device.id === id);
  }, id);
}

test("a failed SOAP read keeps the last observed bit separate from reachability", async ({
  page,
  openPwa,
  deviceFactory,
}) => {
  await setRefreshInterval(page, 0);
  const device = await deviceFactory("Switch");
  const other = await deviceFactory("Dimmer");
  const toggle = card(page, device.name).getByRole("checkbox");
  await openPwa();
  await expect(toggle).toBeChecked();
  expect(await cached(page, device.id)).toMatchObject({ state: 1, isOnline: true });

  const read = page.waitForResponse((response) => response.url().endsWith(list));
  device.mock.failReads = true;
  await refresh(page);
  const response = await read;
  expect(response.status()).toBe(200);
  const { devices } = await response.json();
  expect(devices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: device.id, isOnline: false }),
      expect.objectContaining({ id: other.id, isOnline: true }),
    ])
  );
  expect(devices.find((entry: { id: string }) => entry.id === device.id)).not.toHaveProperty(
    "state"
  );
  await expect(status(page, other.name)).toHaveText("On");
  await expect(status(page, device.name)).toHaveText("Offline");
  await expect(toggle).toBeDisabled();
  expect.soft(await cached(page, device.id), "offline must retain last observed On").toMatchObject({
    state: 1,
    isOnline: false,
  });
  await expect.soft(toggle, "offline must not display a false Off bit").toBeChecked();

  // On a reload the last observation is available only in the persisted cache.
  await openPwa();
  await expect(status(page, device.name)).toHaveText("Offline");
  await expect(toggle).toBeDisabled();
  await expect
    .soft(toggle, "reload must retain the offline device's last observed bit")
    .toBeChecked();

  device.mock.failReads = false;
  device.mock.state.power = null;
  await refresh(page);
  await expect(status(page, device.name)).toHaveText("Unknown");
  await expect(toggle).toHaveCount(0);
  for (const action of ["on", "off"]) {
    await expect(
      card(page, device.name).getByRole("button", { name: `Turn ${device.name} ${action}` })
    ).toBeEnabled();
  }
  const unknown = await cached(page, device.id);
  expect(unknown).toHaveProperty("isOnline", true);
  expect(unknown).not.toHaveProperty("state");

  device.mock.state.power = 0;
  await refresh(page);
  await expect(status(page, device.name)).toHaveText("Off");
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  expect(await cached(page, device.id)).toMatchObject({ state: 0, isOnline: true });
  expect(device.mock.writes).toEqual([]);
});

test("a scheduled poll updates brightness without stealing keyboard focus", async ({
  page,
  openPwa,
  deviceFactory,
}) => {
  const interval = 30_000;
  await setRefreshInterval(page, interval);
  await page.clock.install();
  const { name, mock, id } = await deviceFactory("Dimmer", { power: 1, brightness: 35 });
  await openPwa();
  const slider = page.getByRole("slider", { name: `Brightness for ${name}` });
  await expect(slider).toHaveValue("35");

  // macOS Tab traversal depends on system keyboard settings. This test is
  // about retaining focus through a poll, not how the slider receives it.
  await slider.focus();
  await expect(slider, "slider must start focused before the scheduled poll").toBeFocused();
  expect(mock.writes).toEqual([]);

  mock.state.brightness = 64;
  const read = page.waitForResponse((response) => response.url().endsWith(list));
  await page.clock.fastForward(interval);
  expect((await read).status()).toBe(200);
  await expect(slider).toHaveValue("64");
  expect(await cached(page, id)).toHaveProperty("brightness", 64);
  expect(mock.writes).toEqual([]);
  await expect(slider, "scheduled poll must preserve slider focus").toBeFocused();

  // Use the page keyboard, not locator.press(), which could restore focus itself.
  const write = page.waitForResponse((response) => response.url().endsWith("/brightness"));
  await page.keyboard.press("ArrowRight");
  expect((await write).status()).toBe(200);
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue("65");
  expect(mock.writes).toEqual([{ power: 1, brightness: 65 }]);
});
