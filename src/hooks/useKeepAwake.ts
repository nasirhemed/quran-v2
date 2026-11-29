import { useEffect, useSyncExternalStore } from "react";
import { browserKeepAwakeEnv, KeepAwake } from "@/lib/keepAwake";

/**
 * Keep the screen on while reading (lib/keepAwake.ts): on by default, remembered in localStorage "keepScreenOn"
 * (Settings → Reading).
 */
const KEY = "keepScreenOn";
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

let current = typeof localStorage === "undefined" ? true : read();

export function setKeepScreenOn(on: boolean) {
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    // storage blocked: the choice holds for this visit
  }
  current = on;
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEY) return;
    current = read();
    l();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(l);
    window.removeEventListener("storage", onStorage);
  };
}

export function useKeepScreenOnSetting(): boolean {
  return useSyncExternalStore(subscribe, () => current, () => true);
}

/** Can this browser keep the screen on? (Screen Wake Lock: Chrome, Edge, Safari 16.4+, Firefox 126+.) */
export const keepAwakeSupported = typeof navigator !== "undefined" && "wakeLock" in navigator;

/** Holds the screen on while the calling page is mounted and the setting is on. */
export function useKeepAwake(active = true) {
  const on = useKeepScreenOnSetting();
  useEffect(() => {
    if (!active || !on || !keepAwakeSupported) return;
    const k = new KeepAwake(browserKeepAwakeEnv());
    return () => k.stop();
  }, [active, on]);
}
