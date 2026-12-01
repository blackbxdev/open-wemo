/**
 * Tests for DeviceService.setOn / setOff / toggle: the power-confirmation
 * flow. The SET reply's state is an observation, not a discard: when the
 * confirmation read is unreadable, the service falls back to it. And
 * toggle publishes the state it observed, never the state it sent.
 *
 * The service is exercised with its two seams patched on the instance —
 * requireDevice (the saved record) and getDeviceClient (a fake client
 * with canned replies) — so no module mocks are needed and this file
 * cannot leak a mock into another test file.
 */

import { describe, expect, test } from "bun:test";
import type { WemoDeviceClient } from "../../wemo/device";
import type { SavedDevice } from "../../wemo/types";
import { WemoDeviceType } from "../../wemo/types";
import { DeviceService } from "../index";

type FakeClient = Pick<WemoDeviceClient, "turnOn" | "turnOff" | "toggle" | "readPowerConfirmation">;

function makeService(client: FakeClient): DeviceService {
  const service = new DeviceService();
  const saved: SavedDevice = {
    id: "dimmer-1",
    name: "Test Dimmer",
    deviceType: WemoDeviceType.Dimmer,
    host: "192.168.1.100",
    port: 49153,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  service.requireDevice = (_id: string) => saved;
  // The fake stands in for the live client; cast is test-only.
  service.getDeviceClient = async () => client as never;
  return service;
}

function captureStateChanged(service: DeviceService) {
  const events: Array<{ id: string; state: number; isOn: boolean; source: string }> = [];
  const unsub = service.events.on("stateChanged", (payload) => {
    events.push({
      id: payload.id,
      state: payload.state,
      isOn: payload.isOn,
      source: payload.source,
    });
  });
  return { events, unsub };
}

describe("DeviceService.setOn", () => {
  test("uses the SET reply state when the confirmation read is unreadable", async () => {
    const service = makeService({
      turnOn: async () => ({ binaryState: 1 }),
      turnOff: async () => undefined,
      toggle: async () => undefined,
      readPowerConfirmation: async () => undefined,
    });
    const { events, unsub } = captureStateChanged(service);
    const result = await service.setOn("dimmer-1");
    expect(result.state).toBe(1);
    expect(result.isOn).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.state).toBe(1);
    unsub();
  });

  test("prefers the readback when it succeeds, even if the SET reply differs", async () => {
    const service = makeService({
      turnOn: async () => ({ binaryState: 0 }),
      turnOff: async () => undefined,
      toggle: async () => undefined,
      readPowerConfirmation: async () => 1,
    });
    const { events, unsub } = captureStateChanged(service);
    const result = await service.setOn("dimmer-1");
    // The SET reply said 0, but the fresh readback says 1: the
    // readback is the newer observation and wins.
    expect(result.state).toBe(1);
    expect(result.isOn).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.state).toBe(1);
    unsub();
  });

  test("reports unknown and emits nothing when both SET reply and readback are unreadable", async () => {
    const service = makeService({
      turnOn: async () => undefined,
      turnOff: async () => undefined,
      toggle: async () => undefined,
      readPowerConfirmation: async () => undefined,
    });
    const { events, unsub } = captureStateChanged(service);
    const result = await service.setOn("dimmer-1");
    expect(result.state).toBeUndefined();
    expect(result.isOn).toBeUndefined();
    expect(events).toHaveLength(0);
    unsub();
  });
});

describe("DeviceService.setOff", () => {
  test("uses the SET reply state when the confirmation read is unreadable", async () => {
    const service = makeService({
      turnOn: async () => undefined,
      turnOff: async () => ({ binaryState: 0 }),
      toggle: async () => undefined,
      readPowerConfirmation: async () => undefined,
    });
    const { events, unsub } = captureStateChanged(service);
    const result = await service.setOff("dimmer-1");
    expect(result.state).toBe(0);
    expect(result.isOn).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]?.state).toBe(0);
    unsub();
  });
});

describe("DeviceService.toggle", () => {
  test("publishes the observed state, not the sent state", async () => {
    const service = makeService({
      turnOn: async () => undefined,
      turnOff: async () => undefined,
      // The client observed 1 after the toggle (e.g. the device
      // reported 1 in its SET reply even though 0 was sent).
      toggle: async (hooks) => {
        hooks?.onDispatch?.();
        hooks?.onAcknowledged?.(0);
        return { binaryState: 1 };
      },
      readPowerConfirmation: async () => 1,
    });
    const { events, unsub } = captureStateChanged(service);
    const result = await service.toggle("dimmer-1");
    expect(result.state).toBe(1);
    expect(result.isOn).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.state).toBe(1);
    unsub();
  });

  test("reports unknown and emits nothing when the client observed no state", async () => {
    const service = makeService({
      turnOn: async () => undefined,
      turnOff: async () => undefined,
      toggle: async (hooks) => {
        hooks?.onDispatch?.();
        hooks?.onAcknowledged?.(0);
        return undefined;
      },
      readPowerConfirmation: async () => undefined,
    });
    const { events, unsub } = captureStateChanged(service);
    const result = await service.toggle("dimmer-1");
    expect(result.state).toBeUndefined();
    expect(result.isOn).toBeUndefined();
    expect(events).toHaveLength(0);
    unsub();
  });
});
