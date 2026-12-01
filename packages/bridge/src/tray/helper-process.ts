import { spawn } from "node:child_process";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import type { Action, Menu } from "systray2";

const READY_TIMEOUT_MS = 3000;

// systray2's JS wrapper cannot take an executable path and doesn't settle ready()
// if the child exits before its handshake. Use the helper's JSON-lines protocol directly.
export function startTrayHelper(
  path: string,
  menu: Menu,
  onClick: (index: number) => void,
  onFailure: (error: unknown) => void
) {
  const child = spawn(path, [], { windowsHide: true, stdio: "pipe" });
  const lines = createInterface({ input: child.stdout });
  const ready = Promise.withResolvers<void>();
  let initialized = false;
  let stopping = false;
  let stderr = "";
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const readyTimer = setTimeout(() => {
    fail(new Error(`Tray helper did not become ready within ${READY_TIMEOUT_MS} ms${detail()}`));
  }, READY_TIMEOUT_MS);

  const closed = new Promise<void>((resolve) => {
    child.once("close", (code, signal) => {
      lines.close();
      if (!stopping) fail(new Error(`Tray helper exited (${signal ?? code})${detail()}`));
      clearTimeout(killTimer);
      resolve();
    });
  });

  function detail() {
    return stderr.trim() ? `: ${stderr.trim()}` : "";
  }

  function fail(error: unknown) {
    if (stopping) return;
    if (initialized) onFailure(error);
    else ready.reject(error);
    stop();
  }

  function send(action: Action) {
    if (!stopping) child.stdin.write(`${JSON.stringify(action)}\n`);
  }

  function stop(gracefully = false) {
    if (stopping) return closed;
    stopping = true;
    clearTimeout(readyTimer);
    if (!initialized) ready.reject(new Error("Tray startup canceled"));
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (gracefully && initialized) {
        child.stdin.end(`${JSON.stringify({ type: "exit" })}\n`);
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
      } else {
        child.kill("SIGKILL");
      }
    }
    return closed;
  }

  child.once("spawn", () => console.log(`[Tray] Launched tray helper: ${basename(path)}`));
  child.on("error", (cause) => fail(new Error("Could not launch tray helper", { cause })));
  child.stdin.on("error", fail);
  lines.on("error", fail);
  child.stderr.on("error", fail);
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  });

  lines.on("line", (line) => {
    if (stopping) return;
    try {
      const event = JSON.parse(line);
      if (!initialized && event?.type === "ready") {
        child.stdin.write(`${JSON.stringify(menu)}\n`);
        clearTimeout(readyTimer);
        initialized = true;
        ready.resolve();
      } else if (initialized && event?.type === "clicked" && Number.isInteger(event.seq_id)) {
        onClick(event.seq_id);
      }
    } catch (error) {
      fail(error);
    }
  });

  return { ready: ready.promise, closed, send, stop };
}
