/**
 * DeviceService — shared boundary between REST API and smart-home integrations.
 *
 * Wraps SQLite persistence + WeMo SOAP control so Matter (and future
 * integrations) do not duplicate device logic.
 */

import { getDatabase } from "../db";
import {
  DeviceNotFoundError,
  DeviceOfflineError,
  InsightNotSupportedError,
  StateUnknownError,
  ValidationError,
} from "../server/errors";
import { DeviceError, WemoDeviceClient } from "../wemo/device";
import { getDeviceByAddress } from "../wemo/discovery";
import { InsightDeviceClient, convertToPowerData, supportsInsight } from "../wemo/insight";
import {
  isKeepAliveEnabled,
  markManualOff,
  markManualOn,
  setKeepAliveEnabled,
} from "../wemo/keepalive";
import { fetchRulesDb, parseAllRulesFromDb } from "../wemo/rules";
import { clearDeviceRules } from "../wemo/scheduler";
import { WemoDeviceType } from "../wemo/types";
import type { DeviceState, SavedDevice } from "../wemo/types";
import { DeviceEventBus } from "./events";
import type { ControlResult, DeviceStateResult, DeviceWithState } from "./types";

export type {
  ControlResult,
  DeviceStateResult,
  DeviceWithState,
  DeviceServiceEventMap,
} from "./types";
export { DeviceEventBus } from "./events";

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

interface PowerRevision {
  awaitingSample: boolean;
}

/**
 * Central device lifecycle and control service.
 */
export class DeviceService {
  readonly events = new DeviceEventBus();
  private readonly latestPowerRevisions = new Map<string, PowerRevision>();

  /** Gets a saved device by ID, throwing if not found. */
  requireDevice(id: string): SavedDevice {
    const device = getDatabase().getDeviceById(id);
    if (!device) {
      throw new DeviceNotFoundError(id);
    }
    return device;
  }

  /** Lists all saved devices. */
  listDevices(): SavedDevice[] {
    return getDatabase().getAllDevices();
  }

  /** Lists devices with optional live state polling. */
  async listDevicesWithState(includeState: boolean): Promise<DeviceWithState[] | SavedDevice[]> {
    const devices = this.listDevices();
    if (!includeState) {
      return devices;
    }
    return Promise.all(
      devices.map(async (device) => {
        // Only a poll started after an ACK can reconcile it, and only until
        // another sample consumes it or a newer SET starts on this device.
        const revision = this.latestPowerRevisions.get(device.id);
        const pending = revision?.awaitingSample ? revision : undefined;
        const status = await this.getState(device.id);
        const { state } = status;
        if (
          pending?.awaitingSample &&
          pending === this.latestPowerRevisions.get(device.id) &&
          status.isOnline &&
          (state === 0 || state === 1 || state === 8)
        ) {
          pending.awaitingSample = false;
          this.events.emit("stateChanged", {
            id: device.id,
            state,
            isOn: state === 1 || state === 8, // Matter treats standby as on, as at startup.
            source: "poll",
          });
        }
        return { ...device, ...status };
      })
    );
  }

  /** Gets a WeMo client for a saved device, throwing if offline. */
  async getDeviceClient(device: SavedDevice): Promise<WemoDeviceClient> {
    const wemoDevice = await getDeviceByAddress(device.host, device.port);
    if (!wemoDevice) {
      throw new DeviceOfflineError(device.id, "Device not reachable");
    }
    return new WemoDeviceClient(wemoDevice);
  }

  /** Gets an Insight client, throwing if offline or unsupported. */
  async getInsightClient(device: SavedDevice): Promise<InsightDeviceClient> {
    const wemoDevice = await getDeviceByAddress(device.host, device.port);
    if (!wemoDevice) {
      throw new DeviceOfflineError(device.id, "Device not reachable");
    }
    if (!supportsInsight(wemoDevice)) {
      throw new InsightNotSupportedError(device.id);
    }
    return new InsightDeviceClient(wemoDevice);
  }

  /** Polls binary state with a timeout (never throws for offline). */
  async getState(deviceId: string): Promise<DeviceStateResult> {
    const device = this.requireDevice(deviceId);
    const offlineResult: DeviceStateResult = {
      isOnline: false,
      error: "Device not reachable (timeout)",
    };

    try {
      return await withTimeout<DeviceStateResult>(
        (async (): Promise<DeviceStateResult> => {
          const client = await this.getDeviceClient(device);
          const { binaryState, brightness } = await client.getState();
          return {
            isOnline: true,
            state: binaryState,
            brightness,
            liveDeviceType: client.info.deviceType,
          };
        })(),
        6000,
        offlineResult
      );
    } catch (error) {
      return {
        isOnline: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  /**
   * Adds or updates a device in SQLite and emits lifecycle events.
   */
  async saveDevice(input: {
    id?: string;
    name: string;
    host: string;
    port?: number;
    deviceType?: WemoDeviceType;
  }): Promise<{ device: SavedDevice; created: boolean }> {
    const missingFields: string[] = [];
    if (!input.name) missingFields.push("name");
    if (!input.host) missingFields.push("host");
    if (missingFields.length > 0) {
      throw new ValidationError(
        `Missing required fields: ${missingFields.join(", ")}`,
        missingFields
      );
    }

    const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
    const hostnameRegex =
      /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;

    if (!ipv4Regex.test(input.host) && !hostnameRegex.test(input.host)) {
      throw new ValidationError("Invalid host: must be a valid IP address or hostname", ["host"]);
    }

    if (ipv4Regex.test(input.host)) {
      const octets = input.host.split(".").map(Number);
      if (octets.some((octet) => octet < 0 || octet > 255)) {
        throw new ValidationError("Invalid IP address: octets must be 0-255", ["host"]);
      }
    }

    if (input.port !== undefined) {
      if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
        throw new ValidationError("Invalid port: must be an integer between 1 and 65535", ["port"]);
      }
    }

    const db = getDatabase();
    const now = new Date().toISOString();
    let deviceId = input.id;
    let deviceType = input.deviceType ?? ("Switch" as WemoDeviceType);
    const existed = deviceId ? db.getDeviceById(deviceId) !== null : false;

    if (!deviceId) {
      try {
        const discovered = await getDeviceByAddress(input.host, input.port ?? 49153);
        if (discovered) {
          deviceId = discovered.id;
          deviceType = discovered.deviceType;
        }
      } catch {
        // Ignore discovery errors
      }
    }

    if (!deviceId) {
      deviceId = `manual:${input.host}:${input.port ?? 49153}`;
    }

    const wasExisting = existed || db.getDeviceById(deviceId) !== null;

    const device: SavedDevice = {
      id: deviceId,
      name: input.name,
      deviceType,
      host: input.host,
      port: input.port ?? 49153,
      createdAt: now,
      updatedAt: now,
    };

    // Preserve createdAt for updates
    if (wasExisting) {
      const existing = db.getDeviceById(deviceId);
      if (existing) {
        device.createdAt = existing.createdAt;
      }
    }

    db.saveDevice(device);

    if (wasExisting) {
      this.events.emit("deviceUpdated", device);
    } else {
      this.events.emit("deviceAdded", device);
    }

    return { device, created: !wasExisting };
  }

  /** Updates device properties and emits deviceUpdated. */
  updateDevice(id: string, updates: { name?: string; host?: string; port?: number }): SavedDevice {
    const existing = this.requireDevice(id);
    const updated: SavedDevice = {
      ...existing,
      name: updates.name ?? existing.name,
      host: updates.host ?? existing.host,
      port: updates.port ?? existing.port,
      updatedAt: new Date().toISOString(),
    };
    getDatabase().saveDevice(updated);
    this.events.emit("deviceUpdated", updated);
    return updated;
  }

  /**
   * Updates host/port after background discovery (IP change).
   * Emits deviceUpdated so Matter can refresh reachability metadata.
   */
  syncDeviceAddress(id: string, host: string, port: number): SavedDevice | null {
    const existing = getDatabase().getDeviceById(id);
    if (!existing) return null;
    if (existing.host === host && existing.port === port) {
      getDatabase().updateLastSeen(id);
      return existing;
    }
    const updated: SavedDevice = {
      ...existing,
      host,
      port,
      updatedAt: new Date().toISOString(),
    };
    getDatabase().saveDevice(updated);
    this.events.emit("deviceUpdated", updated);
    return updated;
  }

  /** Deletes a device and emits deviceRemoved. */
  deleteDevice(id: string): void {
    this.requireDevice(id);
    getDatabase().deleteDevice(id);
    this.latestPowerRevisions.delete(id);
    clearDeviceRules(id);
    this.events.emit("deviceRemoved", { id });
  }

  private beginPowerCommand(id: string): PowerRevision {
    // Advance at SET dispatch, not discovery or preflight. A write can take
    // effect before ACK, but a request refused before SET supersedes nothing.
    const revision = { awaitingSample: false };
    this.latestPowerRevisions.set(id, revision);
    return revision;
  }

  private publishPowerResult(
    revision: PowerRevision,
    source: "api" | "matter",
    result: ControlResult
  ): void {
    const { id, state, action } = result;
    // A late command result can neither publish stale state nor re-arm polling.
    if (revision !== this.latestPowerRevisions.get(id)) return;
    if (state === undefined) {
      revision.awaitingSample = source === "api" && action !== "brightness";
    } else {
      this.events.emit("stateChanged", { id, state, isOn: state === 1, source });
    }
  }

  /** Turns a device on. */
  async setOn(deviceId: string, source: "api" | "matter" = "api"): Promise<ControlResult> {
    const device = this.requireDevice(deviceId);
    const client = await this.getDeviceClient(device);
    const revision = this.beginPowerCommand(device.id);
    const setResponse = await client.turnOn();
    markManualOn(device.id);
    const newState = await client.readPowerConfirmation();
    // The SET reply is itself an observation: if the confirmation
    // read is unreadable, fall back to it rather than reporting
    // unknown for a write the device acknowledged. Only when both
    // are unreadable is the state unknown.
    const observed = newState ?? setResponse?.binaryState;
    const result: ControlResult = {
      id: device.id,
      action: "on",
    };
    if (observed !== undefined) {
      result.state = observed;
      result.isOn = observed === 1;
    }
    this.publishPowerResult(revision, source, result);
    return result;
  }

  /** Turns a device off. */
  async setOff(deviceId: string, source: "api" | "matter" = "api"): Promise<ControlResult> {
    const device = this.requireDevice(deviceId);
    const client = await this.getDeviceClient(device);
    const revision = this.beginPowerCommand(device.id);
    const setResponse = await client.turnOff();
    markManualOff(device.id);
    const newState = await client.readPowerConfirmation();
    // The SET reply is itself an observation: if the confirmation
    // read is unreadable, fall back to it rather than reporting
    // unknown for a write the device acknowledged. Only when both
    // are unreadable is the state unknown.
    const observed = newState ?? setResponse?.binaryState;
    const result: ControlResult = {
      id: device.id,
      action: "off",
    };
    if (observed !== undefined) {
      result.state = observed;
      result.isOn = observed === 1;
    }
    this.publishPowerResult(revision, source, result);
    return result;
  }

  /** Toggles a device. */
  async toggle(deviceId: string, source: "api" | "matter" = "api"): Promise<ControlResult> {
    const device = this.requireDevice(deviceId);
    const client = await this.getDeviceClient(device);
    let revision: PowerRevision | undefined;
    let observed: { binaryState: 0 | 1 | 8 } | undefined;
    try {
      observed = await client.toggle({
        onDispatch: () => {
          revision = this.beginPowerCommand(device.id);
        },
        onAcknowledged: (command) => {
          // Keep-alive follows the acknowledged manual command, not whatever
          // the device reports (or doesn't report) as observed state.
          if (command === 0) {
            markManualOff(device.id);
          } else {
            markManualOn(device.id);
          }
        },
      });
    } catch (error) {
      // Refusing to guess is correct, but a 500 leaves the card with
      // no way forward. Surface this as 409 so the UI can offer On/Off.
      if (error instanceof DeviceError && error.operation === "toggle") {
        throw new StateUnknownError(device.id);
      }
      throw error;
    }

    const result: ControlResult = {
      id: device.id,
      action: "toggle",
    };
    // The client returns the state it OBSERVED, not the state it
    // sent. When it observed nothing (SET reply and readback both
    // unreadable), report unknown and emit nothing rather than
    // publishing the sent state as if it were confirmed.
    if (observed !== undefined) {
      result.state = observed.binaryState;
      result.isOn = observed.binaryState === 1;
    }
    if (revision) this.publishPowerResult(revision, source, result);
    return result;
  }

  /** Sets the brightness level (0-100) on a standalone dimmer. */
  async setBrightness(
    deviceId: string,
    level: number,
    source: "api" | "matter" = "api"
  ): Promise<ControlResult> {
    const device = this.requireDevice(deviceId);
    if (!Number.isFinite(level) || level < 0 || level > 100) {
      throw new ValidationError("Invalid brightness: must be a number between 0 and 100", [
        "brightness",
      ]);
    }
    const client = await this.getDeviceClient(device);
    // Gate on the discovered capability, not the saved record: only a
    // standalone Dimmer accepts SetBinaryState brightness. A plain
    // Switch would otherwise return 200 while merely toggling, and a
    // Link-bridge Bulb needs SetDeviceStatus (capability 10008).
    if (client.info.deviceType !== WemoDeviceType.Dimmer) {
      throw new ValidationError(
        `Device does not support brightness control (type: ${client.info.deviceType})`,
        ["brightness"]
      );
    }
    const revision = this.beginPowerCommand(device.id);
    const { state: setState } = await client.setBrightness(level);
    // The SetBinaryState response carries the device's confirmed state
    // (BinaryState + brightness in the pyWeMo recordings), so use it
    // when present and skip the readback. Only read back when the Set
    // reply carried no state at all.
    let state: DeviceState | undefined = setState;
    if (!state) {
      try {
        state = await client.getState();
      } catch {
        state = undefined;
      }
    }
    // The write was acknowledged, but when neither the Set reply nor a
    // readback observed the resulting state, report unknown: omit
    // state/isOn/brightness instead of the sent level. The sent level
    // is not observed state, and Matter trusts stateChanged as the
    // device's actual state, so the event is emitted only for
    // observed state. The PWA leaves the slider where the user put it
    // and the next poll reconciles.
    const result: ControlResult = {
      id: device.id,
      action: "brightness",
    };
    if (state) {
      // Report only what was observed. A readback whose BinaryState
      // was garbage carries no power state (binaryState undefined):
      // do not report it as off, and do not emit stateChanged for a
      // state that was never observed. A brightness that did parse is
      // still observed and is reported on its own.
      if (state.binaryState !== undefined) {
        result.state = state.binaryState;
        result.isOn = state.binaryState === 1;
      }
      if (state.brightness !== undefined) {
        result.brightness = state.brightness;
      }
    }
    this.publishPowerResult(revision, source, result);
    return result;
  }

  /** Gets binary state (throws if offline). */
  async getBinaryState(deviceId: string): Promise<{
    id: string;
    state?: number;
    isOn?: boolean;
    isStandby?: boolean;
    brightness?: number;
  }> {
    const device = this.requireDevice(deviceId);
    const client = await this.getDeviceClient(device);
    const { binaryState, brightness } = await client.getState();
    // Unknown (not off) for a garbage BinaryState: omit state/isOn/
    // isStandby rather than reporting the device as off.
    const result: {
      id: string;
      state?: number;
      isOn?: boolean;
      isStandby?: boolean;
      brightness?: number;
    } = { id: device.id };
    if (binaryState !== undefined) {
      result.state = binaryState;
      result.isOn = binaryState === 1;
      result.isStandby = binaryState === 8;
    }
    if (brightness !== undefined) {
      result.brightness = brightness;
    }
    return result;
  }

  /** Insight power data. */
  async getInsight(deviceId: string) {
    const device = this.requireDevice(deviceId);
    const client = await this.getInsightClient(device);
    const powerData = await client.getPowerData();
    const rawParams = await client.getInsightParams();
    return { id: device.id, power: powerData, raw: rawParams };
  }

  async getThreshold(deviceId: string) {
    const device = this.requireDevice(deviceId);
    const client = await this.getInsightClient(device);
    const thresholdMilliwatts = await client.getPowerThreshold();
    return {
      id: device.id,
      thresholdWatts: thresholdMilliwatts / 1000,
      thresholdMilliwatts,
    };
  }

  async setThreshold(deviceId: string, watts: number) {
    if (typeof watts !== "number" || !Number.isFinite(watts) || watts < 0 || watts > 50) {
      throw new ValidationError("Invalid watts: must be a number between 0 and 50", ["watts"]);
    }
    const device = this.requireDevice(deviceId);
    const client = await this.getInsightClient(device);
    const milliwatts = Math.round(watts * 1000);
    await client.setPowerThreshold(milliwatts);
    return {
      id: device.id,
      thresholdWatts: milliwatts / 1000,
      thresholdMilliwatts: milliwatts,
    };
  }

  async resetThreshold(deviceId: string) {
    const device = this.requireDevice(deviceId);
    const client = await this.getInsightClient(device);
    await client.resetPowerThreshold();
    const confirmedMilliwatts = await client.getPowerThreshold();
    return {
      id: device.id,
      thresholdWatts: confirmedMilliwatts / 1000,
      thresholdMilliwatts: confirmedMilliwatts,
    };
  }

  getKeepAlive(deviceId: string) {
    const device = this.requireDevice(deviceId);
    return { id: device.id, enabled: isKeepAliveEnabled(device.id) };
  }

  async setKeepAlive(deviceId: string, enabled: boolean) {
    if (typeof enabled !== "boolean") {
      throw new ValidationError("Invalid enabled: must be a boolean", ["enabled"]);
    }
    const device = this.requireDevice(deviceId);
    setKeepAliveEnabled(device.id, enabled);

    if (device.deviceType === "Insight") {
      try {
        const client = await this.getInsightClient(device);
        const autoThresholdWatts = enabled ? 0 : 8;
        const displayThresholdMilliwatts = enabled ? 1 : 8000;
        await Promise.all([
          client.setAutoPowerThreshold(autoThresholdWatts),
          client.setPowerThreshold(displayThresholdMilliwatts),
        ]);

        if (enabled) {
          const state = await client.getBinaryState();
          if (state === 0 || state === 8) {
            markManualOff(device.id);
          }
        }

        console.log(
          `[KeepAlive] Set auto threshold to ${autoThresholdWatts}W, display threshold to ${displayThresholdMilliwatts}mW for "${device.name}"`
        );
      } catch (error) {
        console.error(
          `[KeepAlive] Failed to set power thresholds for "${device.name}":`,
          error instanceof Error ? error.message : error
        );
      }
    }

    return { id: device.id, enabled };
  }

  async getInsightDiagnostics(deviceId: string) {
    const device = this.requireDevice(deviceId);
    const client = await this.getInsightClient(device);

    const [insightParams, thresholdMilliwatts, rulesResult] = await Promise.all([
      client.getInsightParams(),
      client.getPowerThreshold(),
      fetchRulesDb(device.host, device.port),
    ]);

    const powerData = convertToPowerData(insightParams);
    const allRules = parseAllRulesFromDb(rulesResult.dbBuffer);
    const nonTimerRules = allRules.filter((r) => r.type !== "Timer");
    const stateLabels: Record<number, string> = { 0: "off", 1: "on", 8: "standby" };

    return {
      id: device.id,
      insight: {
        state: insightParams.state,
        stateLabel: stateLabels[insightParams.state] ?? "unknown",
        instantPowerMilliwatts: insightParams.instantPower,
        instantPowerWatts: insightParams.instantPower / 1000,
        reportedThresholdMilliwatts: insightParams.standbyThreshold,
        reportedThresholdWatts: insightParams.standbyThreshold / 1000,
        power: powerData,
      },
      threshold: {
        milliwatts: thresholdMilliwatts,
        watts: thresholdMilliwatts / 1000,
      },
      rules: {
        dbVersion: rulesResult.version,
        totalCount: allRules.length,
        timerCount: allRules.length - nonTimerRules.length,
        nonTimerCount: nonTimerRules.length,
        all: allRules,
      },
    };
  }
}

/** Singleton DeviceService. */
let instance: DeviceService | null = null;

export function getDeviceService(): DeviceService {
  if (!instance) {
    instance = new DeviceService();
  }
  return instance;
}

/** Reset singleton (tests). */
export function resetDeviceService(): void {
  instance?.events.removeAllListeners();
  instance = null;
}
