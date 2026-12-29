// Bridge to the native app shells (android/ and ios/ in this repo). The
// native side injects `window.ConfgenAndroid` (the iOS shell injects a
// synchronous shim over WKScriptMessageHandler with the same shape); on the
// plain web it is absent and every helper here is a no-op, so the site
// behaves exactly as before.

export type AndroidCoreState = "stopped" | "starting" | "started" | "stopping" | "error";

export interface AndroidGroupItem {
  tag: string;
  type: string;
  /** URL-test delay in ms; 0 = not tested / failed. */
  delay: number;
}

export interface AndroidGroup {
  tag: string;
  type: string;
  selectable: boolean;
  selected: string;
  items: AndroidGroupItem[];
}

export interface AndroidCoreStatus {
  state: AndroidCoreState;
  message: string;
  coreVersion: string;
  /** Epoch ms when the core entered "started"; 0 when not running. */
  startedAt: number;
  uplinkRate: number;
  downlinkRate: number;
  uplinkTotal: number;
  downlinkTotal: number;
  connectionsIn: number;
  connectionsOut: number;
  groups: AndroidGroup[];
}

interface ConfgenAndroidNative {
  /** Returns "ok" (VPN permission flow may still be showing) or an error message. */
  start(configJson: string): string;
  stop(): string;
  /** JSON-encoded AndroidCoreStatus. */
  getStatus(): string;
  /** Returns "ok:<where>" or an error message. */
  saveConfig(name: string, text: string): string;
  coreVersion(): string;
  getLogs(): string;
  urlTest(tag: string): string;
  selectOutbound(groupTag: string, itemTag: string): string;
  /** Target platform for generated configs; Android shells omit it. */
  platform?(): string;
}

declare global {
  interface Window {
    ConfgenAndroid?: ConfgenAndroidNative;
  }
}

export const androidBridge = (): ConfgenAndroidNative | null =>
  typeof window !== "undefined" ? (window.ConfgenAndroid ?? null) : null;

export const isAndroidApp = (): boolean => androidBridge() !== null;

/** Platform the embedded core runs on: "android" unless the shell says so. */
export const bridgePlatform = (): "android" | "apple" =>
  androidBridge()?.platform?.() === "apple" ? "apple" : "android";

const parseStatus = (raw: unknown): AndroidCoreStatus | null => {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!value || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    if (typeof v.state !== "string") return null;
    const num = (x: unknown) => (typeof x === "number" ? x : 0);
    const groups = Array.isArray(v.groups)
      ? (v.groups as Record<string, unknown>[]).map((g) => ({
          tag: String(g.tag ?? ""),
          type: String(g.type ?? ""),
          selectable: g.selectable === true,
          selected: String(g.selected ?? ""),
          items: Array.isArray(g.items)
            ? (g.items as Record<string, unknown>[]).map((i) => ({
                tag: String(i.tag ?? ""),
                type: String(i.type ?? ""),
                delay: num(i.delay),
              }))
            : [],
        }))
      : [];
    return {
      state: v.state as AndroidCoreState,
      message: typeof v.message === "string" ? v.message : "",
      coreVersion: typeof v.coreVersion === "string" ? v.coreVersion : "",
      startedAt: num(v.startedAt),
      uplinkRate: num(v.uplinkRate),
      downlinkRate: num(v.downlinkRate),
      uplinkTotal: num(v.uplinkTotal),
      downlinkTotal: num(v.downlinkTotal),
      connectionsIn: num(v.connectionsIn),
      connectionsOut: num(v.connectionsOut),
      groups,
    };
  } catch {
    return null;
  }
};

export const androidStatus = (): AndroidCoreStatus | null => {
  const bridge = androidBridge();
  if (!bridge) return null;
  try {
    return parseStatus(bridge.getStatus());
  } catch {
    return null;
  }
};

/**
 * Subscribe to core status: native pushes `confgen-status` CustomEvents, and
 * a slow poll covers any event missed while the page was loading.
 */
export const subscribeAndroidStatus = (
  onStatus: (status: AndroidCoreStatus) => void,
): (() => void) => {
  const initial = androidStatus();
  if (initial) onStatus(initial);
  const onEvent = (event: Event) => {
    const status = parseStatus((event as CustomEvent).detail);
    if (status) onStatus(status);
  };
  window.addEventListener("confgen-status", onEvent);
  const timer = window.setInterval(() => {
    const status = androidStatus();
    if (status) onStatus(status);
  }, 2000);
  return () => {
    window.removeEventListener("confgen-status", onEvent);
    window.clearInterval(timer);
  };
};
