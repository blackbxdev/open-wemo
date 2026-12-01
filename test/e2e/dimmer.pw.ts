import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const devicesPath = "/api/devices";
const brightnessPath = (id: string) => `${devicesPath}/${encodeURIComponent(id)}/brightness`;
const refreshButton = (page: Page) => page.getByRole("button", { name: "Refresh devices" });

function dimmerCard(page: Page, name: string) {
  const card = page.locator(".device-card").filter({ has: page.getByText(name, { exact: true }) });
  return {
    card,
    slider: card.getByRole("slider", { name: `Brightness for ${name}`, exact: true }),
    label: card.locator("[data-brightness-value]"),
    toggle: card.getByRole("checkbox"),
    status: card.locator(".device-status"),
  };
}

type DeviceCard = ReturnType<typeof dimmerCard>;

async function expectLevel(ui: DeviceCard, level: number) {
  await expect(ui.slider).toHaveValue(String(level));
  await expect(ui.label).toHaveText(`${level}%`);
  expect(await ui.slider.evaluate((node) => node.style.getPropertyValue("--fill"))).toBe(
    `${level}%`
  );
}

async function expectPower(ui: DeviceCard, on: boolean) {
  await expect(ui.status).toHaveText(on ? "On" : "Off");
  await expect(ui.toggle).toBeChecked({ checked: on });
}

function waitForResponse(page: Page, path: string, method: "GET" | "POST") {
  return page.waitForResponse((response) => {
    const { pathname, search } = new URL(response.url());
    return pathname + search === path && response.request().method() === method;
  });
}

async function refresh(page: Page) {
  await refreshButton(page).click();
  // The button is re-enabled only after loadDevices() settles (even for a dropped poll).
  await expect(refreshButton(page)).toBeEnabled();
}

const waitForPoll = (page: Page) =>
  waitForResponse(page, `${devicesPath}?includeState=true`, "GET");

async function expectPollLevel(
  response: Awaited<ReturnType<typeof waitForPoll>>,
  id: string,
  level: number
) {
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({
    devices: expect.arrayContaining([expect.objectContaining({ id, brightness: level })]),
  });
}

async function sliderPoint(slider: Locator, level: number, offset = 0) {
  const box = await slider.boundingBox();
  if (!box) throw new Error("Brightness slider has no bounding box");
  // The native range moves the center of the 22px thumb within the track.
  return { x: box.x + 11 + (box.width - 22) * (level / 100), y: box.y + box.height / 2 + offset };
}

function latch() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function holdBrightnessReply(page: Page, id: string) {
  const arrived = latch();
  const forward = latch();
  const deliver = latch();
  await page.route(
    (url) => url.pathname === brightnessPath(id),
    async (route) => {
      arrived.release();
      // Let SOAP take the pre-write snapshot before this request reaches the bridge.
      await forward.promise;
      const response = await route.fetch({ maxRedirects: 0 });
      try {
        await deliver.promise;
        await route.fulfill({ response }); // Send the real bridge reply, unchanged.
      } finally {
        await response.dispose();
      }
    },
    { times: 1 }
  );
  return { arrived: arrived.promise, forward: forward.release, deliver: deliver.release };
}

test.beforeEach(async ({ request }) => {
  // Validation runs before device lookup; a feature build returns 400 even with no saved devices.
  const probe = await request.post(brightnessPath("dimmer-feature-probe"), {
    data: { brightness: -1 },
  });
  test.skip(probe.status() === 404, "This build does not have the dimmer brightness route");
  expect(probe.status()).toBe(400);
  expect(await probe.json()).toMatchObject({ code: "VALIDATION_ERROR" });
});

for (const [liveType, savedType] of [
  ["Dimmer", "Dimmer"],
  ["Switch", "Switch"],
  ["Dimmer", "Switch"],
  ["Switch", "Dimmer"],
] as const) {
  test(`slider visibility follows a live ${liveType} saved as ${savedType}`, async ({
    page,
    request,
    deviceFactory,
    openPwa,
  }) => {
    const { id, name, mock } = await deviceFactory(liveType, { power: 1, brightness: 45 });
    if (liveType !== savedType) {
      // Explicit IDs let the real registration API save a type that differs from setup.xml.
      const listing = await request.get(devicesPath);
      await expect(listing).toBeOK();
      const { devices } = await listing.json();
      const { host, port } = devices.find((device: { id: string }) => device.id === id);
      const saved = await request.post(devicesPath, {
        data: { id, name, host, port, deviceType: savedType },
      });
      await expect(saved).toBeOK();
    }
    const detail = await request.get(`${devicesPath}/${encodeURIComponent(id)}`);
    await expect(detail).toBeOK();
    expect(await detail.json()).toMatchObject({
      device: { id, deviceType: savedType, liveDeviceType: liveType, isOnline: true },
    });

    await openPwa();
    const ui = dimmerCard(page, name);
    await expectPower(ui, true);
    if (liveType === "Dimmer") {
      await expect(ui.slider).toBeVisible();
      await expectLevel(ui, 45);
    } else {
      await expect(ui.card.getByRole("slider")).toHaveCount(0);
      const response = await request.post(brightnessPath(id), { data: { brightness: 60 } });
      expect(response.status()).toBe(400);
      expect(await response.json()).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(mock.writes).toHaveLength(0);
    }
  });
}

test("brightness converges on the device's 53% confirmation for a 60% request", async ({
  page,
  deviceFactory,
  openPwa,
}) => {
  const { id, name, mock } = await deviceFactory("Dimmer", { power: 0, brightness: 59 });
  mock.quantize = (requested) => (requested === 60 ? 53 : requested);
  await openPwa();
  const ui = dimmerCard(page, name);
  await expectPower(ui, false);
  await expectLevel(ui, 59);

  const [response] = await Promise.all([
    waitForResponse(page, brightnessPath(id), "POST"),
    ui.slider.press("ArrowRight"),
  ]);
  expect(response.request().postDataJSON()).toEqual({ brightness: 60 });
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ id, state: 1, isOn: true, brightness: 53 });
  expect(mock.writes).toEqual([{ power: 1, brightness: 60 }]);
  await expectLevel(ui, 53);
  await expectPower(ui, true);
  await expect(ui.slider).toBeEnabled();
});

test("toggle synchronizes the slider with the device's remembered brightness", async ({
  page,
  deviceFactory,
  openPwa,
}) => {
  const { id, name, mock } = await deviceFactory("Dimmer", { power: 1, brightness: 45 });
  await openPwa();
  const ui = dimmerCard(page, name);
  await expectLevel(ui, 45);

  for (const [before, remembered] of [
    [1, 39],
    [0, 67],
  ] as const) {
    const on = before === 0;
    mock.state = { power: before, brightness: remembered };
    const [state] = await Promise.all([
      waitForResponse(page, `${devicesPath}/${encodeURIComponent(id)}/state`, "GET"),
      ui.card.locator("label.toggle").click(),
    ]);
    expect(state.ok()).toBe(true);
    expect(await state.json()).toMatchObject({ id, isOn: on, brightness: remembered });
    await expectPower(ui, on);
    await expectLevel(ui, remembered);
    await expect(ui.toggle).toBeEnabled();
  }
  expect(mock.writes.map(({ power, brightness }) => [power, brightness])).toEqual([
    [0, undefined],
    [1, undefined],
  ]);
});

test("zero sends a power-only off command; 0.4 sends 1% and turns on", async ({
  page,
  request,
  deviceFactory,
  openPwa,
}) => {
  const { id, name, mock } = await deviceFactory("Dimmer", { power: 1, brightness: 45 });
  await openPwa();
  const ui = dimmerCard(page, name);
  const [off] = await Promise.all([
    waitForResponse(page, brightnessPath(id), "POST"),
    ui.slider.press("Home"),
  ]);
  expect(off.ok()).toBe(true);
  expect(off.request().postDataJSON()).toEqual({ brightness: 0 });
  expect(await off.json()).toMatchObject({ id, state: 0, isOn: false });
  await expectPower(ui, false);
  expect(mock.writes[0]?.power).toBe(0);
  expect(mock.writes[0]?.brightness).toBeUndefined();

  // A native step=1 slider cannot submit a fraction; exercise the same real REST route.
  const fractional = await request.post(brightnessPath(id), { data: { brightness: 0.4 } });
  await expect(fractional).toBeOK();
  expect(await fractional.json()).toMatchObject({ id, state: 1, isOn: true, brightness: 1 });
  expect(mock.writes).toHaveLength(2);
  expect(mock.writes[1]).toMatchObject({ power: 1, brightness: 1 });
  await refresh(page);
  await expectPower(ui, true);
  await expectLevel(ui, 1);
});

test.describe("mobile brightness", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("touches 21px above and below the visible track change brightness", async ({
    page,
    deviceFactory,
    openPwa,
  }) => {
    const { name } = await deviceFactory("Dimmer", { power: 1, brightness: 45 });
    await openPwa();
    const ui = dimmerCard(page, name);
    await expect(ui.slider).toHaveCSS("height", "44px");
    await expect(ui.slider).toHaveCSS("background-size", "100% 6px");
    await ui.slider.scrollIntoViewIfNeeded();

    for (const [target, offset] of [
      [22, 21],
      [84, -21],
    ] as const) {
      const { x, y } = await sliderPoint(ui.slider, target, offset);
      await page.touchscreen.tap(x, y);
      // Measure whether the tap reaches the range control. Native touch emulation can
      // deliver input without change (WebKit on Linux); commit is covered separately.
      await expect
        .poll(async () => Math.abs(Number(await ui.slider.inputValue()) - target))
        .toBeLessThanOrEqual(1);
      const brightness = Number(await ui.slider.inputValue());
      await expectLevel(ui, brightness);
      await expect(ui.slider).toBeEnabled();
    }
  });
});

test("a poll already in flight cannot detach a held drag or commit it early", async ({
  page,
  deviceFactory,
  openPwa,
}) => {
  const { id, name, mock } = await deviceFactory("Dimmer", { power: 1, brightness: 45 });
  await openPwa();
  const ui = dimmerCard(page, name);
  await expectLevel(ui, 45);
  const original = await ui.slider.elementHandle();
  if (!original) throw new Error("Expected the mounted brightness slider");
  const held = mock.holdNextRead();
  let mouseDown = false;
  try {
    const poll = waitForPoll(page);
    await refreshButton(page).click();
    await held.captured;
    const thumb = await sliderPoint(ui.slider, 45);
    const first = await sliderPoint(ui.slider, 64);
    const last = await sliderPoint(ui.slider, 79);
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    mouseDown = true;
    await page.mouse.move(first.x, first.y, { steps: 8 });
    const preview = Number(await ui.slider.inputValue());
    expect(Math.abs(preview - 64)).toBeLessThanOrEqual(1);
    await expectLevel(ui, preview);

    held.release();
    await expectPollLevel(await poll, id, 45);
    await expect(refreshButton(page)).toBeEnabled();
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    await expectLevel(ui, preview);
    expect(mock.writes).toHaveLength(0);

    await page.mouse.move(last.x, last.y, { steps: 8 });
    const final = Number(await ui.slider.inputValue());
    expect(Math.abs(final - 79)).toBeLessThanOrEqual(1);
    await expectLevel(ui, final);
    expect(mock.writes).toHaveLength(0);
    const [response] = await Promise.all([
      waitForResponse(page, brightnessPath(id), "POST"),
      page.mouse.up(),
    ]);
    mouseDown = false;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toEqual({ brightness: final });
    expect(mock.writes).toEqual([{ power: 1, brightness: final }]);
    await expectLevel(ui, final);
    await expect(ui.slider).toBeEnabled();
  } finally {
    held.release();
    if (mouseDown) await page.mouse.up();
    await original.dispose();
  }
});

for (const arrival of ["during write", "after confirmation"] as const) {
  test(`a pre-write snapshot arriving ${arrival} cannot undo a brightness write`, async ({
    page,
    deviceFactory,
    openPwa,
  }) => {
    const { id, name, mock } = await deviceFactory("Dimmer", { power: 1, brightness: 59 });
    mock.quantize = (requested) => (requested === 60 ? 53 : requested);
    await openPwa();
    const ui = dimmerCard(page, name);
    await expectLevel(ui, 59);
    const original = await ui.slider.elementHandle();
    if (!original) throw new Error("Expected the mounted brightness slider");
    const write = await holdBrightnessReply(page, id);
    const held = mock.holdNextRead();
    try {
      const confirmation = waitForResponse(page, brightnessPath(id), "POST");
      await ui.slider.press("ArrowRight");
      await write.arrived;
      await expect(ui.slider).toBeDisabled();
      await expectLevel(ui, 60);

      const poll = waitForPoll(page);
      await refreshButton(page).click();
      await held.captured;
      write.forward();
      await expect.poll(() => mock.writes).toEqual([{ power: 1, brightness: 60 }]);

      if (arrival === "during write") {
        held.release();
        await expectPollLevel(await poll, id, 59);
        await expect(refreshButton(page)).toBeEnabled();
        expect(await original.evaluate((node) => node.isConnected)).toBe(true);
        await expect(ui.slider).toBeDisabled();
        await expectLevel(ui, 60);
      }

      write.deliver();
      const response = await confirmation;
      expect(response.ok()).toBe(true);
      expect(await response.json()).toMatchObject({ brightness: 53 });
      await expectLevel(ui, 53);
      await expect(ui.slider).toBeEnabled();

      if (arrival === "after confirmation") {
        held.release();
        await expectPollLevel(await poll, id, 59);
        await expect(refreshButton(page)).toBeEnabled();
        expect(await original.evaluate((node) => node.isConnected)).toBe(true);
        await expectLevel(ui, 53);
      }

      mock.state = { power: 1, brightness: 68 };
      await refresh(page);
      await expectLevel(ui, 68);
    } finally {
      held.release();
      write.forward();
      write.deliver();
      await original.dispose();
    }
  });
}

for (const event of ["pointercancel", "touchcancel"] as const) {
  test(`${event} releases a no-change gesture and lets scheduled polls resume`, async ({
    page,
    deviceFactory,
    openPwa,
  }) => {
    const { id, name, mock } = await deviceFactory("Dimmer", { power: 1, brightness: 50 });
    await page.clock.install();
    await page.addInitScript(() => {
      localStorage.setItem("open-wemo-settings", JSON.stringify({ refreshInterval: 5000 }));
    });
    await openPwa();
    const ui = dimmerCard(page, name);
    await expectLevel(ui, 50);
    const thumb = await sliderPoint(ui.slider, 50);
    let posts = 0;
    let polls = 0;
    page.on("request", (request) => {
      const { pathname, search } = new URL(request.url());
      if (request.method() === "POST" && pathname === brightnessPath(id)) posts++;
      if (
        request.method() === "GET" &&
        pathname === devicesPath &&
        search === "?includeState=true"
      ) {
        polls++;
      }
    });
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    try {
      mock.state = { power: 1, brightness: 64 };
      await page.clock.runFor(5000);
      await expectLevel(ui, 50);

      // Playwright has no cross-browser native cancel action. Deliver the DOM cancel before
      // releasing the pointer, so pointerup or blur cannot make this assertion pass instead.
      await ui.slider.dispatchEvent(event, { bubbles: true });
      const nextPoll = waitForPoll(page);
      await page.clock.runFor(5000);
      await expectPollLevel(await nextPoll, id, 64);
      await expectLevel(ui, 64);
    } finally {
      await page.mouse.up();
    }
    expect(polls).toBe(1);
    expect(posts).toBe(0);
    expect(mock.writes).toHaveLength(0);
  });
}

for (const action of ["on", "off"] as const) {
  test(`unknown power refuses toggle and allows explicit ${action}`, async ({
    page,
    request,
    deviceFactory,
    openPwa,
  }) => {
    const { id, name, mock } = await deviceFactory("Dimmer", { power: null, brightness: 45 });
    const path = `${devicesPath}/${encodeURIComponent(id)}`;
    await openPwa();
    const ui = dimmerCard(page, name);
    await expect(ui.status).toHaveText("Unknown");
    await expect(ui.toggle).toHaveCount(0);
    await expectLevel(ui, 45);
    for (const choice of ["on", "off"]) {
      await expect(
        ui.card.getByRole("button", { name: `Turn ${name} ${choice}`, exact: true })
      ).toBeEnabled();
    }

    const refusal = await request.post(`${path}/toggle`);
    expect(refusal.status()).toBe(409);
    expect(await refusal.json()).toMatchObject({ code: "STATE_UNKNOWN", deviceId: id });
    expect(mock.writes).toHaveLength(0);

    const on = action === "on";
    const [response] = await Promise.all([
      waitForResponse(page, `${path}/${action}`, "POST"),
      ui.card.getByRole("button", { name: `Turn ${name} ${action}`, exact: true }).click(),
    ]);
    expect(response.ok()).toBe(true);
    expect(await response.json()).toMatchObject({ id, action, state: Number(on), isOn: on });
    expect(mock.writes).toHaveLength(1);
    expect(mock.writes[0]?.power).toBe(Number(on));
    expect(mock.writes[0]?.brightness).toBeUndefined();
    await expectPower(ui, on);
    await expect(ui.card.locator(".power-actions")).toHaveCount(0);

    // A later poll that omits power is unknown, not an instruction to mark the card Off.
    mock.state = { power: null, brightness: 51 };
    await refresh(page);
    await expectLevel(ui, 51);
    await expect(ui.card.locator(".device-status")).toHaveText("Unknown");
    await expect(ui.card.getByRole("checkbox")).toHaveCount(0);
    for (const action of ["on", "off"]) {
      await expect(
        ui.card.getByRole("button", { name: `Turn ${name} ${action}`, exact: true })
      ).toBeEnabled();
    }
  });
}
