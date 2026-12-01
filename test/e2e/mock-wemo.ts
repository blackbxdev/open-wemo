const service = "urn:Belkin:service:basicevent:1";
const control = "/upnp/control/basicevent1";
const headers = { "Content-Type": "text/xml; charset=utf-8" };

export type DeviceKind = "Switch" | "Dimmer";
export type DeviceState = { power: 0 | 1 | null; brightness: number };
type ReadGate = { capture: () => void; released: Promise<void>; release: () => void };

/** Synthetic setup.xml and RTOS-style basicevent SOAP; not a LAN/SSDP simulator. */
export class MockWemo {
  readonly writes: { power: 0 | 1; brightness?: number }[] = [];
  readonly name: string;
  readonly id: string;
  readonly url: URL;
  setupReads = 0;
  failReads = false;
  quantize = (requested: number) => requested;
  private readonly server;
  private readGate?: ReadGate;

  constructor(
    readonly kind: DeviceKind,
    public state: DeviceState
  ) {
    this.name = `E2E ${kind}`;
    this.id = `E2E-${kind.toUpperCase()}`;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.respond(request),
    });
    this.url = this.server.url;
  }

  holdNextRead() {
    if (this.readGate) throw new Error("A mock SOAP read is already armed");
    const captured = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const gate = {
      capture: captured.resolve,
      released: released.promise,
      release: released.resolve,
    };
    this.readGate = gate;
    return {
      captured: captured.promise,
      release: () => {
        if (this.readGate === gate) this.readGate = undefined;
        gate.release();
      },
    };
  }

  async stop() {
    this.readGate?.release();
    await this.server.stop(true);
  }

  private async respond(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/setup.xml") {
      this.setupReads++;
      const type = this.kind === "Dimmer" ? "dimmer" : "controllee";
      return new Response(
        `
        <root xmlns="urn:Belkin:device-1-0"><device>
          <deviceType>urn:Belkin:device:${type}:1</deviceType>
          <friendlyName>${this.name}</friendlyName><manufacturer>Belkin International Inc.</manufacturer>
          <modelName>${this.kind}</modelName><UDN>uuid:${this.id}</UDN>
          <serialNumber>${this.id}</serialNumber>
          <serviceList><service><serviceType>${service}</serviceType><controlURL>${control}</controlURL></service></serviceList>
        </device></root>`,
        { headers }
      );
    }
    if (request.method !== "POST" || path !== control) return new Response(null, { status: 404 });
    const action = /#(GetBinaryState|SetBinaryState)"?$/.exec(
      request.headers.get("SOAPACTION") ?? ""
    )?.[1];
    if (!action) return new Response("Unsupported SOAP action", { status: 400 });
    if (action === "GetBinaryState" && this.failReads) {
      return new Response("Device temporarily unreachable", { status: 503 });
    }
    if (action === "SetBinaryState") {
      const body = await request.text();
      const power = /<BinaryState>([01])<\/BinaryState>/.exec(body)?.[1];
      if (power === undefined) return new Response("Missing binary state", { status: 400 });
      const level = /<brightness>([^<]+)<\/brightness>/.exec(body)?.[1];
      const brightness = level === undefined ? undefined : Number(level);
      if (
        brightness !== undefined &&
        (!Number.isInteger(brightness) || brightness < 1 || brightness > 100)
      ) {
        return new Response("Invalid dimmer brightness", { status: 400 });
      }
      const bit = power === "1" ? 1 : 0;
      this.writes.push({ power: bit, ...(brightness === undefined ? {} : { brightness }) });
      this.state = {
        power: bit,
        brightness: brightness === undefined ? this.state.brightness : this.quantize(brightness),
      };
    }
    // Snapshot before opening the latch, so a concurrent SET cannot change the delayed reply.
    const { power, brightness } = this.state;
    if (action === "GetBinaryState" && this.readGate) {
      const gate = this.readGate;
      this.readGate = undefined;
      gate.capture();
      await gate.released;
    }
    return new Response(
      `
      <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
        <u:${action}Response xmlns:u="${service}">
          ${power === null ? "" : `<BinaryState>${power}</BinaryState>`}
          ${this.kind === "Dimmer" ? `<brightness>${brightness}</brightness>` : ""}
        </u:${action}Response>
      </s:Body></s:Envelope>`,
      { headers }
    );
  }
}
