import { expect, spyOn, test } from "bun:test";
import type { Endpoint } from "@matter/main";
import * as db from "../../../db";
import { getDeviceService, resetDeviceService } from "../../../device-service";
import type { DeviceServiceEventMap } from "../../../device-service";
import { createApp } from "../../../server";
import { _resetForTesting } from "../../../wemo/keepalive";
import { WemoDeviceType } from "../../../wemo/types";
import { MatterBridge } from "../bridge";

const ID = "matter-reconciliation-switch";
const GET = "GetBinaryState";
const SET = "SetBinaryState";
const binary = (state: number | string) => `<BinaryState>${state}</BinaryState>`;
const SETUP_XML = `<root><device><UDN>${ID}</UDN><manufacturer>Belkin</manufacturer>
  <friendlyName>Test Switch</friendlyName><deviceType>urn:Belkin:device:controllee:1</deviceType>
  <modelName>Switch</modelName></device></root>`;

function makeMatterSwitch(
  readState: () => string | undefined | Promise<string>,
  applyPower: (command: 0 | 1) => string
) {
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/setup.xml") return new Response(SETUP_XML);
      const [service, action] =
        request.headers.get("SOAPAction")?.replaceAll('"', "").split("#") ?? [];
      if (request.method !== "POST" || path !== "/upnp/control/basicevent1") {
        return new Response(null, { status: 404 });
      }
      let inner: string | undefined;
      if (action === GET) {
        calls.push(GET);
        inner = await readState();
      } else if (action === SET) {
        const bit = (await request.text()).match(/<BinaryState>([01])<\/BinaryState>/)?.[1];
        if (bit === "0" || bit === "1") {
          calls.push(`${SET}(${bit})`);
          inner = applyPower(bit === "1" ? 1 : 0);
        }
      }
      if (inner === undefined) return new Response(null, { status: 500 });
      return new Response(
        `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="${service}">${inner}</u:${action}Response></s:Body></s:Envelope>`
      );
    },
  });
  const database = new db.DatabaseManager(":memory:");
  const getDatabase = spyOn(db, "getDatabase").mockReturnValue(database);
  const service = getDeviceService();
  const bridge = new MatterBridge(service);
  const events: DeviceServiceEventMap["stateChanged"][] = [];
  const unsubscribe = service.events.on("stateChanged", (event) => events.push(event));
  database.saveDevice({
    id: ID,
    name: "Test Switch",
    deviceType: WemoDeviceType.Switch,
    host: server.url.hostname,
    port: Number(server.url.port),
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });

  // Use the real bridge subscription/write guard without starting a Matter fabric.
  const state = { onOff: { onOff: true } };
  const endpoint = {
    state,
    stateOf: () => ({ reachable: true }),
    async set(update: typeof state) {
      state.onOff.onOff = update.onOff.onOff;
      // biome-ignore lint/complexity/useLiteralKeys: Simulate the real endpoint change callback.
      await bridge["handleMatterOnOffChange"](ID, state.onOff.onOff);
    },
  };
  // biome-ignore lint/complexity/useLiteralKeys: Bracket access keeps this test seam private.
  bridge["endpoints"].set(ID, endpoint as unknown as Endpoint);
  // biome-ignore lint/complexity/useLiteralKeys: Subscribe without starting a Matter fabric.
  bridge["subscribeToDeviceService"]();

  return {
    service,
    app: createApp({ enableLogging: false }),
    state,
    endpoint,
    events,
    calls,
    async close() {
      unsubscribe();
      await bridge.stop();
      resetDeviceService();
      _resetForTesting();
      getDatabase.mockRestore();
      database.close();
      await server.stop(true);
    },
  };
}

test("Matter only reconciles an ACK-only REST toggle from a later valid list observation", async () => {
  const reads = [binary(1), binary(1), "", binary("garbage"), binary(0)];
  const { service, app, state, events, calls, close } = makeMatterSwitch(
    () => reads.shift(),
    () => ""
  );
  const setOff = spyOn(service, "setOff");
  try {
    const initial = await service.getState(ID);
    expect(initial).toMatchObject({ isOnline: true, state: 1 });

    const toggle = await app.request(`/api/devices/${ID}/toggle`, { method: "POST" });
    expect(toggle.status).toBe(200);
    expect(await toggle.json()).toEqual({ id: ID, action: "toggle" });
    expect(events).toEqual([]);
    expect(state.onOff.onOff).toBe(true);

    const unknown = await app.request("/api/devices?includeState=true");
    expect(unknown.status).toBe(200);
    const { devices } = (await unknown.json()) as { devices: unknown[] };
    expect(devices[0]).toMatchObject({ id: ID, isOnline: true });
    expect(devices[0]).not.toHaveProperty("state");
    expect(events).toEqual([]);
    expect(state.onOff.onOff).toBe(true);

    const observed = await app.request("/api/devices?includeState=true");
    expect(observed.status).toBe(200);
    expect(await observed.json()).toMatchObject({
      devices: [{ id: ID, isOnline: true, state: 0 }],
    });
    expect(state.onOff.onOff).toBe(false);
    expect(events).toEqual([{ id: ID, state: 0, isOn: false, source: "poll" }]);
    expect(setOff).not.toHaveBeenCalled();
    expect(calls).toEqual([GET, GET, `${SET}(0)`, GET, GET, GET]);
  } finally {
    setOff.mockRestore();
    await close();
  }
});

function holdSample() {
  const captured = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  return {
    captured: captured.promise,
    async hold(bit: number, reply = binary(bit)) {
      captured.resolve(bit);
      await release.promise;
      return reply;
    },
    release: release.resolve,
  };
}

test("a held list sample cannot roll back a newer Matter Off", async () => {
  const oldSample = holdSample();
  const offConfirmation = holdSample();
  let bit: 0 | 1 = 1;
  let reads = 0;
  const { app, state, endpoint, events, calls, close } = makeMatterSwitch(
    () => {
      switch (++reads) {
        case 1:
          return ""; // REST On confirmation has no observed bit.
        case 2:
          return oldSample.hold(bit);
        case 3:
          return offConfirmation.hold(bit);
        default:
          return binary(bit);
      }
    },
    (command) => {
      bit = command;
      return command === 1 ? "" : binary(bit);
    }
  );
  const list = async () => app.request("/api/devices?includeState=true");
  let olderList: Promise<Response> | undefined;
  let matterOff: Promise<void> | undefined;
  try {
    const on = await app.request(`/api/devices/${ID}/on`, { method: "POST" });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ id: ID, action: "on" });
    expect(events).toEqual([]);
    expect(state.onOff.onOff).toBe(true);

    olderList = list();
    expect(await oldSample.captured).toBe(1);
    matterOff = endpoint.set({ onOff: { onOff: false } });
    expect(await offConfirmation.captured).toBe(0);
    expect(state.onOff.onOff).toBe(false);

    oldSample.release();
    const older = await olderList;
    expect(older.status).toBe(200);
    expect(await older.json()).toMatchObject({ devices: [{ id: ID, isOnline: true, state: 1 }] });
    const afterOlderReply = state.onOff.onOff;

    offConfirmation.release();
    await matterOff;
    const afterOffConfirmation = state.onOff.onOff;

    const fresh = await list();
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toMatchObject({ devices: [{ id: ID, isOnline: true, state: 0 }] });
    const afterFreshList = state.onOff.onOff;
    // Check the whole sequence, including on red: the stale reply must not change Matter at all.
    expect(calls).toEqual([`${SET}(1)`, GET, GET, `${SET}(0)`, GET, GET]);
    expect({ afterOlderReply, afterOffConfirmation, afterFreshList }).toEqual({
      afterOlderReply: false,
      afterOffConfirmation: false,
      afterFreshList: false,
    });
    expect(events).toEqual([{ id: ID, state: 0, isOn: false, source: "matter" }]);
  } finally {
    oldSample.release();
    offConfirmation.release();
    await Promise.allSettled([olderList, matterOff]);
    await close();
  }
});

test.each([
  { action: "toggle", status: 409, error: { code: "STATE_UNKNOWN", deviceId: ID } },
  {
    action: "brightness",
    status: 400,
    error: {
      code: "VALIDATION_ERROR",
      message: "Device does not support brightness control (type: Switch)",
      fields: ["brightness"],
    },
  },
])("a refused $action ($status) preserves pending Matter Off reconciliation", async (refusal) => {
  const offConfirmation = holdSample();
  let bit: 0 | 1 = 1;
  let reads = 0;
  let readable = false;
  const { app, state, events, calls, close } = makeMatterSwitch(
    () => {
      if (++reads === 1) return offConfirmation.hold(bit, "");
      return readable ? binary(bit) : "";
    },
    (command) => {
      bit = command;
      return "";
    }
  );
  let pendingOff: Promise<Response> | undefined;
  try {
    pendingOff = Promise.resolve(app.request(`/api/devices/${ID}/off`, { method: "POST" }));
    expect(await offConfirmation.captured).toBe(0);
    expect(calls).toEqual([`${SET}(0)`, GET]);
    expect(events).toEqual([]);
    expect(state.onOff.onOff).toBe(true);

    offConfirmation.release();
    const off = await pendingOff;
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ id: ID, action: "off" });

    const refused = await app.request(`/api/devices/${ID}/${refusal.action}`, {
      method: "POST",
      ...(refusal.action === "brightness" && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brightness: 60 }),
      }),
    });
    expect(refused.status).toBe(refusal.status);
    expect(await refused.json()).toMatchObject(refusal.error);
    expect(events).toEqual([]);
    expect(state.onOff.onOff).toBe(true);

    readable = true;
    const checkpoints = [];
    for (let read = 0; read < 2; read++) {
      const fresh = await app.request("/api/devices?includeState=true");
      expect(fresh.status).toBe(200);
      expect(await fresh.json()).toMatchObject({ devices: [{ id: ID, isOnline: true, state: 0 }] });
      checkpoints.push({ matterOn: state.onOff.onOff, events: [...events] });
    }
    // Toggle reads preflight; brightness discovers capability without a SOAP GET.
    const preflight = refusal.action === "toggle" ? [GET] : [];
    expect(calls).toEqual([`${SET}(0)`, GET, ...preflight, GET, GET]);
    const reconciled = {
      matterOn: false,
      events: [{ id: ID, state: 0, isOn: false, source: "poll" as const }],
    };
    expect(checkpoints).toEqual([reconciled, reconciled]);
  } finally {
    offConfirmation.release();
    await Promise.allSettled([pendingOff]);
    await close();
  }
});
