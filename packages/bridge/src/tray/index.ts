import type { MenuItem as HelperMenuItem, Menu } from "systray2";
import iconErrorIcoPath from "../../assets/icon-error.ico" with { type: "file" };
import iconErrorPngPath from "../../assets/icon-error.png" with { type: "file" };
import iconIcoPath from "../../assets/icon.ico" with { type: "file" };
import iconPngPath from "../../assets/icon.png" with { type: "file" };
import { startTrayHelper } from "./helper-process";

export type TrayState = "running" | "error" | "idle";
export type MenuClickHandler = (itemId: string) => void | Promise<void>;

export interface MenuItem {
  id: string;
  title: string;
  tooltip?: string;
  enabled?: boolean;
  checked?: boolean;
}

export interface TrayConfig {
  tooltip?: string;
  onReady?: () => void;
  onExit?: () => void;
  onClick?: MenuClickHandler;
}

async function loadIcon(state: TrayState): Promise<string> {
  const windows = process.platform === "win32";
  const path =
    state === "error"
      ? windows
        ? iconErrorIcoPath
        : iconErrorPngPath
      : windows
        ? iconIcoPath
        : iconPngPath;
  try {
    return Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64");
  } catch (error) {
    console.warn(`[Tray] Failed to load icon: ${path}`, error);
    // Minimal valid 1x1 transparent PNG.
    return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  }
}

function helperMenuItem(item: MenuItem, index: number): HelperMenuItem & { __id: number } {
  // The Linux helper doesn't display checkmarks, so keep systray2's title suffix.
  const title = process.platform === "linux" && item.checked ? `${item.title} (√)` : item.title;
  return {
    title,
    tooltip: item.tooltip || item.title,
    enabled: item.enabled !== false,
    checked: item.checked ?? false,
    __id: index + 1,
  };
}

function warnUnavailable(error: unknown) {
  console.warn("[Tray] System tray unavailable; bridge will continue without it:", error);
}

async function loadTrayHelper() {
  // Keep helper resolution inside the non-fatal startup boundary, including in dev.
  const { extractTrayHelper } = await import("./helper-assets");
  return extractTrayHelper();
}

export class AppTray {
  private helper: ReturnType<typeof startTrayHelper> | null = null;
  private starting?: Promise<void>;
  private cleanup?: Promise<void>;
  private closing = false;
  private currentState: TrayState = "idle";
  private menuItems: MenuItem[] = [];

  constructor(
    private config: TrayConfig = {},
    private extract = loadTrayHelper
  ) {}

  async create(menuItems: MenuItem[]): Promise<void> {
    if (this.helper || this.starting || this.closing) {
      console.warn("[Tray] Tray already created");
      return;
    }
    this.starting = this.initialize(menuItems);
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async initialize(menuItems: MenuItem[]): Promise<void> {
    try {
      this.menuItems = menuItems;
      const items = [
        ...menuItems,
        { id: "", title: "", enabled: false },
        { id: "exit", title: "Exit", tooltip: "Close Open Wemo" },
      ];
      const menu = await this.getMenu("running", items);
      const { path, dispose } = await this.extract();
      const cleanup = () =>
        dispose().catch((error) => {
          console.warn("[Tray] Could not remove extracted tray helper:", error);
        });
      if (this.closing) {
        await cleanup();
        return;
      }
      try {
        const helper = startTrayHelper(
          path,
          menu,
          (index) => {
            if (index === items.length - 1) {
              this.config.onExit?.();
              return;
            }
            const item = this.menuItems[index];
            if (item) {
              Promise.resolve(this.config.onClick?.(item.id)).catch((error) => {
                console.warn(`[Tray] Menu action failed: ${item.id}`, error);
              });
            }
          },
          (error) => {
            this.helper = null;
            this.currentState = "idle";
            warnUnavailable(error);
          }
        );
        this.helper = helper;
        this.cleanup = helper.closed.then(cleanup);
      } catch (error) {
        await cleanup();
        throw error;
      }
      await this.helper.ready;
      if (this.closing || !this.helper) return;
      this.currentState = "running";
      this.config.onReady?.();
      console.log("[Tray] System tray created");
    } catch (error) {
      if (!this.closing) warnUnavailable(error);
      await this.helper?.stop();
      await this.cleanup;
      this.helper = null;
      this.currentState = "idle";
    }
  }

  private async getMenu(state: TrayState, items = this.menuItems): Promise<Menu> {
    return {
      icon: await loadIcon(state),
      title: "",
      tooltip: this.config.tooltip || "Open Wemo",
      items: items.map(helperMenuItem),
    };
  }

  updateState(state: TrayState): void {
    const helper = this.helper;
    if (!helper || this.currentState === "idle" || state === this.currentState) return;
    this.currentState = state;
    this.getMenu(state)
      .then((menu) => {
        if (this.helper === helper && this.currentState === state) {
          helper.send({ type: "update-menu", menu });
          console.log(`[Tray] State updated to: ${state}`);
        }
      })
      .catch((error) => console.warn("[Tray] Failed to update icon:", error));
  }

  updateMenuItem(itemId: string, updates: Partial<MenuItem>): void {
    if (!this.helper) return;
    const index = this.menuItems.findIndex((item) => item.id === itemId);
    const item = this.menuItems[index];
    if (!item) {
      console.warn(`[Tray] Menu item not found: ${itemId}`);
      return;
    }
    Object.assign(item, updates);
    this.helper.send({ type: "update-item", seq_id: index, item: helperMenuItem(item, index) });
  }

  async destroy(): Promise<void> {
    this.closing = true;
    try {
      await this.helper?.stop(true);
      await this.starting;
      await this.cleanup;
    } finally {
      this.helper = null;
      this.currentState = "idle";
      this.closing = false;
    }
  }

  getState(): TrayState {
    return this.currentState;
  }

  isActive(): boolean {
    return this.helper !== null;
  }
}

export function createTray(config?: TrayConfig): AppTray {
  return new AppTray(config);
}
