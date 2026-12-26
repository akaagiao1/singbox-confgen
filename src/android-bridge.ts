// Bridge to the Android app shell (android/ in this repo). The native side
// injects `window.ConfgenAndroid`; on the plain web it is absent and every
// helper here is a no-op, so the site behaves exactly as before.

export type AndroidCoreState = "stopped" | "starting" | "started" | "stopping" | "error";

export interface AndroidCoreStatus {
  state: AndroidCoreState;
  message: string;
  coreVersion: string;
  /** Epoch ms when the core entered "started"; 0 when not running. */
  startedAt: number;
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
}

declare global {
  interface Window {
    ConfgenAndroid?: ConfgenAndroidNative;
  }
}

export const androidBridge = (): ConfgenAndroidNative | null =>
  typeof window !== "undefined" ? (window.ConfgenAndroid ?? null) : null;

export const isAndroidApp = (): boolean => androidBridge() !== null;

const parseStatus = (raw: unknown): AndroidCoreStatus | null => {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!value || typeof value !== "object") return null;
    const { state, message, coreVersion, startedAt } = value as Record<string, unknown>;
    if (typeof state !== "string") return null;
    return {
      state: state as AndroidCoreState,
      message: typeof message === "string" ? message : "",
      coreVersion: typeof coreVersion === "string" ? coreVersion : "",
      startedAt: typeof startedAt === "number" ? startedAt : 0,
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
