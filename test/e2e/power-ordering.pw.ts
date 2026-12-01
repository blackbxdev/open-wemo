import type { Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures";

const list = "/api/devices?includeState=true";
const power = (action: string) => `/api/devices/dimmer/${action}`;
const dimmer = {
  id: "dimmer",
  name: "Test Dimmer",
  isOnline: true,
  deviceType: "Dimmer",
  state: 1,
};
const other = {
  id: "switch",
  name: "Other Switch",
  isOnline: true,
  deviceType: "Switch",
  state: 1,
};

type Device = Omit<typeof dimmer, "state"> & { state?: number; brightness?: number };

function latch() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function hold(page: Page, path: string) {
  const arrived = latch();
  const reply = Promise.withResolvers<{ status: number; json: unknown }>();
  await page.route(
    (url) => url.pathname + url.search === path,
    async (route) => {
      arrived.release();
      await route.fulfill(await reply.promise);
    },
    { times: 1 }
  );
  return {
    arrived: arrived.promise,
    reply: (json: unknown, status = 200) => reply.resolve({ status, json }),
  };
}

async function serve(page: Page, path: string, json: unknown, status = 200) {
  await page.route(
    (url) => url.pathname + url.search === path,
    (route) => route.fulfill({ status, json })
  );
}

async function mockList(page: Page, device: Device) {
  await serve(page, list, { devices: [device, other] });
}

const unavailable = { code: "UNAVAILABLE", message: "List unavailable" };
const refreshButton = (page: Page) => page.getByRole("button", { name: "Refresh devices" });
const card = (page: Page, id = dimmer.id) => page.locator(`[data-device-id="${id}"].device-card`);
const toggle = (page: Page) => card(page).getByRole("checkbox");
const slider = (page: Page) => card(page).getByRole("slider");
const status = (page: Page, id?: string) => card(page, id).locator(".device-status");
const action = (page: Page, name: "on" | "off") =>
  card(page).getByRole("button", { name: `Turn ${dimmer.name} ${name}`, exact: true });

async function refresh(page: Page) {
  await refreshButton(page).click();
  await expect(refreshButton(page)).toBeEnabled();
}

async function cached(page: Page, id = dimmer.id): Promise<Device> {
  return page.evaluate((id) => {
    const cache = JSON.parse(localStorage.getItem("open-wemo-devices-cache") ?? "null");
    return cache.devices.find((device: { id: string }) => device.id === id);
  }, id);
}

async function clickToggle(page: Page) {
  await card(page).locator("label.toggle").click();
}

async function expectUnknown(page: Page) {
  await expect(status(page)).toHaveText("Unknown");
  await expect(toggle(page)).toHaveCount(0);
  await expect(action(page, "on")).toBeEnabled();
  await expect(action(page, "off")).toBeEnabled();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("open-wemo-settings", JSON.stringify({ refreshInterval: 0 }));
  });
});

async function requestBrightness(page: Page, value: number) {
  // Set the exact level for the REST ordering cases. Native input is tested separately.
  await slider(page).evaluate((input: HTMLInputElement, level) => {
    input.value = String(level);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

test("a failed later refresh keeps an unconfirmed brightness preview out of the cache", async ({
  page,
  openPwa,
}) => {
  const initial = { ...dimmer, brightness: 45 };
  await mockList(page, initial);
  await openPwa();
  await expect(slider(page)).toHaveValue("45");
  const write = await hold(page, power("brightness"));
  try {
    await requestBrightness(page, 60);
    await write.arrived;
    await refresh(page); // Complete the old 45% poll while the write is in flight.
    write.reply({ id: dimmer.id });
    await expect(slider(page)).toBeEnabled();
    await expect(slider(page)).toHaveValue("60");
    expect(await cached(page)).toHaveProperty("brightness", 45);

    await serve(page, list, unavailable, 503);
    await refresh(page);
    await expect(page.locator(".offline-banner")).toBeVisible();
    await expect.soft(slider(page)).toHaveValue("60");
    await expect.soft(card(page).getByText("60% (unconfirmed)")).toBeVisible();
    expect(await cached(page)).toHaveProperty("brightness", 45);

    await mockList(page, { ...initial, brightness: 57 });
    await refresh(page);
    await expect(slider(page)).toHaveValue("57");
    await expect(card(page).locator("[data-brightness-value]")).toHaveText("57%");
    expect(await cached(page)).toHaveProperty("brightness", 57);
  } finally {
    write.reply({});
  }
});

test("a state-less brightness ACK does not strand a held update to another card", async ({
  page,
  openPwa,
}) => {
  const initial = { ...dimmer, brightness: 35 };
  await mockList(page, initial);
  await openPwa();
  await expect(status(page, other.id)).toHaveText("On");
  const write = await hold(page, power("brightness"));
  try {
    await requestBrightness(page, 73);
    await write.arrived;
    await serve(page, list, { devices: [initial, { ...other, state: 0 }] });
    await refresh(page);
    expect(await cached(page, other.id)).toHaveProperty("state", 0);

    // No follow-up refresh: only the ACK can release the deferred redraw.
    write.reply({ id: dimmer.id });
    await expect(slider(page)).toBeEnabled();
    await expect(slider(page)).toHaveValue("73");
    expect(await cached(page)).toHaveProperty("brightness", 35);
    await expect(status(page, other.id)).toHaveText("Off");
    await expect(card(page, other.id).getByRole("checkbox")).not.toBeChecked();
  } finally {
    write.reply({});
  }
});

test("a current dimmer readback applies all observed fields without inventing missing brightness", async ({
  page,
  openPwa,
}) => {
  await mockList(page, { ...dimmer, brightness: 45 });
  await serve(page, power("toggle"), { id: dimmer.id, state: 0, isOn: false });
  await openPwa();
  for (const sample of [{ state: 1, brightness: 58 }, { state: 1 }]) {
    const readback = await hold(page, power("state"));
    try {
      await clickToggle(page);
      await readback.arrived;
      await expect(status(page)).toHaveText("Off");
      await expect(toggle(page)).toBeDisabled();
      expect(await cached(page)).toHaveProperty("state", 0);

      readback.reply(sample);
      await expect(toggle(page)).toBeEnabled();
      await expect.soft(status(page)).toHaveText("On");
      await expect.soft(toggle(page)).toBeChecked();
      await expect(slider(page)).toHaveValue("58");
      expect.soft(await cached(page)).toMatchObject({ state: 1, brightness: 58 });
    } finally {
      readback.reply({});
    }
  }
});

test("confirmed toggle Off is cached before dimmer readback and survives a list 503", async ({
  page,
  openPwa,
}) => {
  await mockList(page, dimmer); // No observed brightness to cache.
  await serve(page, power("toggle"), { state: 0, isOn: false });
  const readback = await hold(page, power("state"));
  try {
    await openPwa();
    await expect(status(page)).toHaveText("On");
    await clickToggle(page);
    await readback.arrived;
    await expect(status(page)).toHaveText("Off");
    expect.soft(await cached(page)).toEqual({ ...dimmer, state: 0 });
    readback.reply({ state: 0, isOn: false }); // Still no brightness.
    await expect(toggle(page)).toBeEnabled();
    await serve(page, list, unavailable, 503);
    await refresh(page);
    await expect(page.locator(".offline-banner")).toBeVisible();
    await expect(status(page)).toHaveText("Off");
    await expect(toggle(page)).not.toBeChecked();
    expect(await cached(page)).not.toHaveProperty("brightness");
  } finally {
    readback.reply({});
  }
});

for (const { label, code, body } of [
  { label: "409 STATE_UNKNOWN", code: 409, body: { code: "STATE_UNKNOWN", message: "Unknown" } },
  { label: "state-less 200", code: 200, body: { id: dimmer.id } },
]) {
  test(`warm toggle ${label} invalidates cached power through a 503 until a fresh poll`, async ({
    page,
    openPwa,
  }) => {
    await mockList(page, { ...dimmer, brightness: 45 });
    await serve(page, power("toggle"), body, code);
    await openPwa();
    await expect(toggle(page)).toBeChecked();
    await clickToggle(page);
    await expectUnknown(page);
    expect.soft(await cached(page)).not.toHaveProperty("state");
    expect(await cached(page)).toHaveProperty("brightness", 45);

    await serve(page, list, unavailable, 503);
    await refresh(page);
    await expect(page.locator(".offline-banner")).toBeVisible();
    await expectUnknown(page);

    await mockList(page, { ...dimmer, state: 0, brightness: 51 });
    await refresh(page);
    await expect(status(page)).toHaveText("Off");
    await expect(toggle(page)).toBeEnabled();
    expect(await cached(page)).toMatchObject({ state: 0, brightness: 51 });
  });
}

for (const { timing, command, failure } of [
  { timing: "before", command: "on", failure: false },
  { timing: "during", command: "toggle", failure: false },
  { timing: "before", command: "on", failure: true },
  { timing: "during", command: "on", failure: true },
] as const) {
  test(`a list ${failure ? "503" : "snapshot"} started ${timing} ${command} cannot roll back its confirmation`, async ({
    page,
    openPwa,
  }) => {
    const isToggle = command === "toggle";
    const observed = isToggle ? 0 : 1;
    const initial = { ...dimmer, state: isToggle ? 1 : undefined, brightness: 45 };
    await mockList(page, initial);
    await serve(page, power("state"), { brightness: 45 });
    await openPwa();
    const stale = await hold(page, list);
    const write = await hold(page, power(command));
    try {
      if (timing === "before") {
        await refreshButton(page).click();
        await stale.arrived;
      }
      if (isToggle) await clickToggle(page);
      else await action(page, "on").click();
      await write.arrived;
      if (timing === "during") {
        await refreshButton(page).click();
        await stale.arrived;
      }
      write.reply({ state: observed, isOn: Boolean(observed) });
      const confirmed = observed ? "On" : "Off";
      // Soft so the parent also reaches the late-reply assertion if it suppressed the render.
      await expect.soft(status(page)).toHaveText(confirmed, { timeout: 1500 });
      expect.soft(await cached(page)).toHaveProperty("state", observed);

      if (failure) stale.reply(unavailable, 503);
      else
        stale.reply({
          devices: [
            { ...initial, state: 1 - observed },
            { ...other, state: 0 },
          ],
        });
      await expect(refreshButton(page)).toBeEnabled();
      await expect.soft(page.locator(".offline-banner")).toHaveCount(0);
      await expect.soft(status(page)).toHaveText(confirmed);
      await expect.soft(toggle(page)).toBeChecked({ checked: Boolean(observed) });
      expect.soft(await cached(page)).toHaveProperty("state", observed);
      if (!failure) {
        await expect(status(page, other.id)).toHaveText("Off");
        expect(await cached(page, other.id)).toHaveProperty("state", 0);
      }

      await mockList(page, { ...initial, state: 1 - observed, brightness: 51 });
      await refresh(page);
      await expect(status(page)).toHaveText(observed ? "Off" : "On");
      expect(await cached(page)).toMatchObject({ state: 1 - observed, brightness: 51 });
    } finally {
      stale.reply({ devices: [] });
      write.reply({});
    }
  });
}

test("a pre-toggle list snapshot cannot roll back a Switch confirmation", async ({
  page,
  openPwa,
}) => {
  await mockList(page, dimmer);
  await openPwa();
  const stale = await hold(page, list);
  const write = await hold(page, `/api/devices/${other.id}/toggle`);
  try {
    await refreshButton(page).click();
    await stale.arrived;
    await card(page, other.id).locator("label.toggle").click();
    await write.arrived;
    write.reply({ state: 0, isOn: false });
    await expect(status(page, other.id)).toHaveText("Off");
    stale.reply({ devices: [dimmer, other] });
    await expect(refreshButton(page)).toBeEnabled();
    await expect.soft(status(page, other.id)).toHaveText("Off");
    expect(await cached(page, other.id)).toHaveProperty("state", 0);

    await mockList(page, dimmer);
    await refresh(page);
    await expect(status(page, other.id)).toHaveText("On");
    expect(await cached(page, other.id)).toHaveProperty("state", 1);
  } finally {
    stale.reply({ devices: [] });
    write.reply({});
  }
});

test("a stale list failure cannot mark the bridge Offline while network detection is pending", async ({
  page,
  openPwa,
}) => {
  await mockList(page, { ...dimmer, state: undefined });
  await openPwa();
  await serve(page, list, unavailable, 503);
  const health = await hold(page, "/api/health");
  await serve(page, power("on"), { state: 1, isOn: true });
  try {
    await refreshButton(page).click();
    await health.arrived;
    await action(page, "on").click();
    await expect.soft(status(page)).toHaveText("On", { timeout: 1500 });
    health.reply({ status: "ok" });
    await expect(refreshButton(page)).toBeEnabled();
    await expect(page.locator(".offline-banner")).toHaveCount(0);
    await expect(status(page)).toHaveText("On");
    expect(await cached(page)).toHaveProperty("state", 1);
  } finally {
    health.reply({ status: "ok" });
  }
});

for (const oldFailure of [false, true]) {
  test(`an older overlapping list ${oldFailure ? "failure" : "success"} cannot undo a newer poll`, async ({
    page,
    openPwa,
  }) => {
    await mockList(page, dimmer);
    await openPwa();
    const stale = await hold(page, list);
    try {
      await refreshButton(page).click();
      await stale.arrived;
      await mockList(page, { ...dimmer, state: 0 });
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(status(page)).toHaveText("Off");
      if (oldFailure) stale.reply(unavailable, 503);
      else stale.reply({ devices: [dimmer, other] });
      await expect(refreshButton(page)).toBeEnabled();
      await expect.soft(page.locator(".offline-banner")).toHaveCount(0);
      await expect(status(page)).toHaveText("Off");
      expect(await cached(page)).toHaveProperty("state", 0);
    } finally {
      stale.reply({ devices: [] });
    }
  });
}

const writeLog = async (page: Page) => {
  // Count dispatch at fetch entry, so zero extra requests needs no delay or negative race.
  await page.addInitScript(() => {
    const writes: string[] = [];
    document.addEventListener("test-read-writes", (event) => {
      (event as CustomEvent<string[]>).detail.push(...writes);
    });
    const original = window.fetch;
    window.fetch = new Proxy(original, {
      apply(target, thisArg, args: Parameters<typeof fetch>) {
        const [input, init] = args;
        if (init?.method === "POST") writes.push(String(input));
        return Reflect.apply(target, thisArg, args);
      },
    });
  });
  return () =>
    page.evaluate(() => {
      const writes: string[] = [];
      document.dispatchEvent(new CustomEvent("test-read-writes", { detail: writes }));
      return writes;
    });
};

for (const command of ["toggle", "on", "brightness"] as const) {
  test(`a pending ${command} blocks other same-device controls at render and dispatch`, async ({
    page,
    openPwa,
  }) => {
    const writes = await writeLog(page);
    const explicit = command === "on";
    const initial = { ...dimmer, state: explicit ? undefined : 1, brightness: 45 };
    await mockList(page, initial);
    await serve(page, power("state"), { brightness: 45 });
    const write = await hold(page, power(command));
    // Contain accidental duplicates on the red build; no real test-device writes.
    const reject = (route: Route) =>
      route.fulfill({ status: 400, json: { message: "Extra write" } });
    await page
      .context()
      .route(
        (url) => /\/api\/devices\/dimmer\/(on|off|toggle|brightness)$/.test(url.pathname),
        reject
      );
    await openPwa();
    const original = await card(page).elementHandle();
    if (!original) throw new Error("Expected a mounted device card");
    try {
      if (command === "brightness") await slider(page).press("Home");
      else if (explicit) await action(page, "on").click();
      else await clickToggle(page);
      await write.arrived;
      await serve(page, list, { devices: [initial, { ...other, state: 0 }] });
      await refresh(page);
      if (command !== "brightness") {
        // Polling really replaced the card and updated the unrelated device.
        expect(await original.evaluate((node) => node.isConnected)).toBe(false);
        await expect(status(page, other.id)).toHaveText("Off");
      } else {
        // Keep the ongoing brightness interaction mounted.
        expect(await original.evaluate((node) => node.isConnected)).toBe(true);
      }
      const primary = explicit ? action(page, "off") : toggle(page);
      expect.soft(await primary.isDisabled()).toBe(true);
      expect.soft(await slider(page).isDisabled()).toBe(true);

      // Bypass the DOM lock as well as native disabled behavior so this checks the
      // per-device dispatch guard independently of the render guard.
      await primary.evaluate(
        (element: HTMLInputElement | HTMLButtonElement, event) => {
          const disabled = element.disabled;
          element.disabled = false;
          element.dispatchEvent(new Event(event, { bubbles: true }));
          element.disabled = disabled;
        },
        explicit ? "click" : "change"
      );
      await slider(page).evaluate((element: HTMLInputElement) => {
        const disabled = element.disabled;
        element.disabled = false;
        element.dispatchEvent(new Event("change", { bubbles: true }));
        element.disabled = disabled;
      });
      expect.soft(await writes()).toEqual([power(command)]);

      const observed = explicit ? 1 : 0;
      write.reply({ state: observed, isOn: Boolean(observed), brightness: 45 });
      await expect(status(page)).toHaveText(explicit ? "On" : "Off");
      await expect(toggle(page)).toBeEnabled();
      await expect(slider(page)).toBeEnabled();
      expect(await cached(page)).toHaveProperty("state", observed);

      const followUp = await hold(page, power("toggle"));
      try {
        await clickToggle(page);
        await followUp.arrived;
        followUp.reply({ state: 1 - observed, isOn: !observed });
        await expect(status(page)).toHaveText(explicit ? "Off" : "On");
      } finally {
        followUp.reply({});
      }
    } finally {
      write.reply({});
      await original.dispose();
    }
  });
}
