import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as db from "../../db";
import { getDeviceService, resetDeviceService } from "../../device-service";
import type { DeviceServiceEventMap } from "../../device-service";
import { _resetForTesting, setKeepAliveEnabled, startKeepAlive } from "../../wemo/keepalive";
import { WemoDeviceType } from "../../wemo/types";
import { createApp } from "../index";

const ID = "insight-test";
const END_OF_TICK = "end-of-tick";
const GET = "GetBinaryState";
const INSIGHT = "GetInsightParams";
const SET = "SetBinaryState";
const OFF = `${SET}(0)`;
const ON = `${SET}(1)`;
const binary = (bit: number) => `<BinaryState>${bit}</BinaryState>`;
const insight = (bit: number) => `<InsightParams>${bit}|0</InsightParams>`;
const SETUP_XML = `<root><device><UDN>${ID}</UDN><manufacturer>Belkin</manufacturer>
  <friendlyName>Test Insight</friendlyName><deviceType>urn:Belkin:device:insight:1</deviceType>
  <modelName>Insight</modelName></device></root>`;

type Reply = () => string | null | Promise<string | null>;
let database: db.DatabaseManager;
let server: Bun.Server<undefined>;
let app: ReturnType<typeof createApp>;
let events: DeviceServiceEventMap["stateChanged"][];
let calls: string[];
let replies: Map<string, Reply[]>;

function queue(call: string, ...responses: (string | null | Reply)[]) {
  const pending = replies.get(call) ?? [];
  pending.push(
    ...responses.map((response) => (typeof response === "function" ? response : () => response))
  );
  replies.set(call, pending);
}

function gate(call: string, response: string | null) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  queue(call, async () => {
    arrived.resolve();
    await release.promise;
    return response;
  });
  return { arrived: arrived.promise, release: () => release.resolve() };
}

beforeEach(() => {
  calls = [];
  replies = new Map();
  events = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/setup.xml") return new Response(SETUP_XML);
      const [service, action] =
        request.headers.get("SOAPAction")?.replaceAll('"', "").split("#") ?? [];
      const expectedPath =
        action === INSIGHT ? "/upnp/control/insight1" : "/upnp/control/basicevent1";
      if (!action || path !== expectedPath || request.method !== "POST") {
        calls.push(`Unexpected ${request.method} ${path} (${action})`);
        return new Response(null, { status: 404 });
      }
      const body = await request.text();
      const call =
        action === SET
          ? `${SET}(${body.match(/<BinaryState>([01])<\/BinaryState>/)?.[1]})`
          : action;
      calls.push(call);
      const inner = await replies.get(call)?.shift()?.();
      if (inner == null) return new Response("SOAP request failed", { status: 503 });
      return new Response(
        `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="${service}">${inner}</u:${action}Response></s:Body></s:Envelope>`
      );
    },
  });
  database = new db.DatabaseManager(":memory:");
  const device = {
    id: ID,
    name: "Test Insight",
    deviceType: WemoDeviceType.Insight,
    host: server.url.hostname,
    port: Number(server.url.port),
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  database.saveDevice(device);
  // The serial loop visits devices by name. The disabled final device tells
  // us the preceding tick finished, even when it made no network requests.
  database.saveDevice({ ...device, id: END_OF_TICK, name: "ZZ end of tick" });
  spyOn(db, "getDatabase").mockReturnValue(database);
  getDeviceService().events.on("stateChanged", (event) => events.push(event));
  app = createApp({ enableLogging: false });
});

afterEach(() => {
  server.stop(true);
  resetDeviceService();
  _resetForTesting();
  mock.restore();
  database.close();
});

function post(action: "on" | "off" | "toggle") {
  return app.request(`/api/devices/${ID}/${action}`, { method: "POST" });
}

async function expectPower(response: Response, action: string, state?: number) {
  expect(response.status).toBe(200);
  if (state === undefined) {
    expect(await response.json()).toEqual({ id: ID, action });
    expect(events).toEqual([]);
  } else {
    expect(await response.json()).toEqual({ id: ID, action, state, isOn: state === 1 });
    expect(events).toEqual([{ id: ID, state, isOn: state === 1, source: "api" }]);
  }
}

async function runKeepAliveTick() {
  const done = Promise.withResolvers<void>();
  const getSetting = database.getBoolSetting.bind(database);
  const sentinel = spyOn(database, "getBoolSetting").mockImplementation((key, fallback) => {
    if (key === `keepalive:${END_OF_TICK}`) done.resolve();
    return getSetting(key, fallback);
  });
  try {
    // Capture just the startup timer, cancel the real timers, then advance
    // the scheduler by firing its callback. SOAP timeouts remain real.
    const timer = spyOn(globalThis, "setTimeout");
    const keepAlive = startKeepAlive();
    keepAlive.stop();
    const [callback, delay] = timer.mock.calls[0] ?? [];
    timer.mockRestore();
    expect(delay).toBe(10_000);
    callback?.();
    await done.promise;
  } finally {
    sentinel.mockRestore();
  }
}

describe("power confirmation routes", () => {
  test.each([
    ["on", ON, 0],
    ["off", OFF, 1],
  ] as const)(
    "%s uses a disagreeing SET observation when confirmation rejects",
    async (action, command, state) => {
      queue(command, binary(state));
      queue(GET, null, null, null);
      await expectPower(await post(action), action, state);
      expect(calls).toEqual([command, GET, GET, GET]);
    }
  );

  test.each([
    ["on", ON],
    ["off", OFF],
    ["toggle", OFF],
  ] as const)(
    "%s returns Unknown when an ACK-only SET is followed by rejected confirmation",
    async (action, command) => {
      const preflight = action === "toggle" ? [GET] : [];
      if (preflight.length) queue(GET, binary(1));
      queue(command, "");
      queue(GET, null, null, null);
      await expectPower(await post(action), action);
      expect(calls).toEqual([...preflight, command, GET, GET, GET]);
    }
  );

  test("explicit On prefers a valid disagreeing readback", async () => {
    queue(ON, binary(1));
    queue(GET, binary(0));
    await expectPower(await post("on"), "on", 0);
    expect(calls).toEqual([ON, GET]);
  });

  test("toggle prefers the SET observation and skips readback", async () => {
    queue(GET, binary(1));
    queue(OFF, binary(1));
    await expectPower(await post("toggle"), "toggle", 1);
    expect(calls).toEqual([GET, OFF]);
  });

  test("toggle refuses unknown preflight state with 409 and no SET", async () => {
    queue(GET, "<BinaryState>garbage</BinaryState>");
    const response = await post("toggle");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "STATE_UNKNOWN" });
    expect(calls).toEqual([GET]);
    expect(events).toEqual([]);
  });

  test("rejected toggle preflight still fails without a SET", async () => {
    queue(GET, null, null, null);
    const response = await post("toggle");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "INTERNAL_ERROR",
      message: expect.stringContaining(GET),
    });
    expect(calls).toEqual([GET, GET, GET]);
    expect(events).toEqual([]);
  });

  test("failed explicit Off SET still fails without a readback or event", async () => {
    queue(OFF, null, null, null);
    const response = await post("off");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "INTERNAL_ERROR",
      message: expect.stringContaining(SET),
    });
    expect(calls).toEqual([OFF, OFF, OFF]);
    expect(events).toEqual([]);
  });
});

describe("Insight keep-alive across power routes", () => {
  beforeEach(() => {
    setKeepAliveEnabled(ID, true);
  });

  test.each([0, 8])(
    "ACK-only toggle-Off with no observation blocks revive at %i",
    async (state) => {
      queue(GET, binary(1), "");
      queue(OFF, "");
      queue(INSIGHT, insight(state));
      queue(ON, binary(1));
      await expectPower(await post("toggle"), "toggle");
      await runKeepAliveTick();
      expect(calls).toEqual([GET, OFF, GET]);
    }
  );

  test("toggle-Off blocks a tick while confirmation is pending and after it rejects", async () => {
    queue(GET, binary(1));
    queue(OFF, "");
    const readback = gate(GET, null);
    queue(GET, null, null);
    queue(INSIGHT, insight(8), insight(8));
    queue(ON, binary(1), binary(1));
    const toggle = post("toggle");
    let pendingCalls: string[];
    try {
      await readback.arrived;
      await runKeepAliveTick();
      pendingCalls = [...calls];
    } finally {
      readback.release();
      await toggle;
    }
    expect(pendingCalls).toEqual([GET, OFF, GET]);
    await expectPower(await toggle, "toggle");
    await runKeepAliveTick();
    expect(calls).toEqual([GET, OFF, GET, GET, GET]);
  });

  test("a tick already awaiting Insight state rechecks the override before reviving", async () => {
    const read = gate(INSIGHT, insight(8));
    queue(ON, binary(1));
    queue(GET, binary(1));
    queue(OFF, binary(0));
    const tick = runKeepAliveTick();
    try {
      await read.arrived;
      await expectPower(await post("toggle"), "toggle", 0);
    } finally {
      read.release();
      await tick;
    }
    expect(calls).toEqual([INSIGHT, GET, OFF]);
  });

  test("failed toggle-Off leaves keep-alive eligible to revive", async () => {
    queue(GET, binary(1));
    queue(OFF, null, null, null);
    queue(INSIGHT, insight(8));
    queue(ON, binary(1));
    const response = await post("toggle");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "INTERNAL_ERROR",
      message: expect.stringContaining(SET),
    });
    expect(events).toEqual([]);
    await runKeepAliveTick();
    expect(calls).toEqual([GET, OFF, OFF, OFF, INSIGHT, ON]);
  });

  test("refused and failed toggles do not clear manual Off; acknowledged manual On does", async () => {
    queue(OFF, "");
    queue(GET, "", "", binary(0), binary(0), "");
    queue(ON, null, null, null, "", binary(1));
    queue(INSIGHT, insight(0), insight(0), insight(0));
    await expectPower(await post("off"), "off");

    expect((await post("toggle")).status).toBe(409);
    await runKeepAliveTick();
    expect(calls).toEqual([OFF, GET, GET]);

    expect((await post("toggle")).status).toBe(500);
    await runKeepAliveTick();
    expect(calls).toEqual([OFF, GET, GET, GET, ON, ON, ON]);

    await expectPower(await post("toggle"), "toggle");
    await runKeepAliveTick();
    expect(calls).toEqual([OFF, GET, GET, GET, ON, ON, ON, GET, ON, GET, INSIGHT, ON]);
  });
});
