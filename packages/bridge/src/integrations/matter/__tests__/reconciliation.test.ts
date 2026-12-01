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

test("Matter only reconciles an ACK-only REST toggle from a later valid list observation", async () => {
  const reads = [binary(1), binary(1), "", binary("garbage"), binary(0)];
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
        inner = reads.shift();
      } else if (action === SET) {
        calls.push(
          `${SET}(${(await request.text()).match(/<BinaryState>([01])<\/BinaryState>/)?.[1]})`
        );
        inner = "";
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
  const setOff = spyOn(service, "setOff");
  try {
    database.saveDevice({
      id: ID,
      name: "Test Switch",
      deviceType: WemoDeviceType.Switch,
      host: server.url.hostname,
      port: Number(server.url.port),
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    const initial = await service.getState(ID);
    expect(initial).toMatchObject({ isOnline: true, state: 1 });

    // Use the real bridge subscription/write guard without starting a Matter fabric.
    const state = { onOff: { onOff: initial.state === 1 } };
    // biome-ignore lint/complexity/useLiteralKeys: Bracket access keeps this test seam private.
    bridge["endpoints"].set(ID, {
      state,
      stateOf: () => ({ reachable: true }),
      async set(update: typeof state) {
        state.onOff.onOff = update.onOff.onOff;
        // biome-ignore lint/complexity/useLiteralKeys: Simulate the real endpoint change callback.
        await bridge["handleMatterOnOffChange"](ID, state.onOff.onOff);
      },
    } as unknown as Endpoint);
    // biome-ignore lint/complexity/useLiteralKeys: Subscribe without starting a Matter fabric.
    bridge["subscribeToDeviceService"]();
    const app = createApp({ enableLogging: false });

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
    unsubscribe();
    await bridge.stop();
    setOff.mockRestore();
    resetDeviceService();
    _resetForTesting();
    getDatabase.mockRestore();
    database.close();
    server.stop(true);
  }
});
