/**
 * Keeps the screen on while the mushaf is open (Screen Wake Lock API), so a phone's own short screen timeout doesn't
 * dim and lock it mid-page. The lock is let go after `idleMs` without a touch, scroll or key, so a phone put down
 * on an open page still sleeps; the next touch takes it again. The browser drops a wake lock whenever the page is
 * hidden, so it is taken again when the page comes back. Without the API (older iOS) nothing happens.
 *
 * Voice Follow mode and Memorize hold their own locks; each lock is separate, so letting go of this one never
 * dims the screen under them.
 */

export const KEEP_AWAKE_IDLE_MS = 10 * 60_000;

/** The browser pieces the controller uses, passed in so it can be tested in Node. */
export interface KeepAwakeEnv {
  request: (() => Promise<WakeLockSentinel>) | null;
  isVisible: () => boolean;
  /** Calls `fn` on a touch, scroll or key press; returns the unsubscribe. */
  onActivity: (fn: () => void) => () => void;
  /** Calls `fn` when the page is shown or hidden; returns the unsubscribe. */
  onVisibility: (fn: () => void) => () => void;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  now: () => number;
}

export class KeepAwake {
  private sentinel: WakeLockSentinel | null = null;
  private requesting = false;
  private idleTimer: unknown = null;
  private lastActivity = 0;
  private stopped = false;
  private unsubs: (() => void)[] = [];

  constructor(
    private env: KeepAwakeEnv,
    private idleMs = KEEP_AWAKE_IDLE_MS,
  ) {
    if (!env.request) return;
    this.lastActivity = env.now();
    this.unsubs.push(
      env.onActivity(() => this.activity()),
      env.onVisibility(() => {
        if (env.isVisible()) this.activity();
      }),
    );
    this.acquire();
    this.armIdle();
  }

  /** Is the lock held right now? */
  get held() {
    return this.sentinel !== null && !this.sentinel.released;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    if (this.idleTimer !== null) this.env.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.release();
  }

  private activity() {
    if (this.stopped) return;
    this.lastActivity = this.env.now();
    if (!this.held) this.acquire();
    if (this.idleTimer === null) this.armIdle();
  }

  /** One timer at a time: when it fires early (activity since), it waits out the rest. */
  private armIdle() {
    const wait = Math.max(0, this.lastActivity + this.idleMs - this.env.now());
    this.idleTimer = this.env.setTimeout(() => {
      this.idleTimer = null;
      if (this.stopped) return;
      if (this.env.now() - this.lastActivity >= this.idleMs) this.release();
      else this.armIdle();
    }, wait);
  }

  private acquire() {
    const request = this.env.request;
    if (!request || this.requesting || this.held || !this.env.isVisible()) return;
    this.requesting = true;
    request().then(
      (s) => {
        this.requesting = false;
        if (this.stopped || this.env.now() - this.lastActivity >= this.idleMs) void s.release().catch(() => undefined);
        else this.sentinel = s;
      },
      // Refused (hidden by now, battery saver, a permissions policy): the next touch tries again
      () => {
        this.requesting = false;
      },
    );
  }

  private release() {
    const s = this.sentinel;
    this.sentinel = null;
    if (s && !s.released) void s.release().catch(() => undefined);
  }
}

/** The real browser, for the hook. */
export function browserKeepAwakeEnv(): KeepAwakeEnv {
  const wl = typeof navigator !== "undefined" ? navigator.wakeLock : undefined;
  const listen = (target: EventTarget, types: string[], fn: () => void) => {
    const opts = { passive: true, capture: true } as const;
    types.forEach((t) => target.addEventListener(t, fn, opts));
    return () => types.forEach((t) => target.removeEventListener(t, fn, opts));
  };
  return {
    request: wl ? () => wl.request("screen") : null,
    isVisible: () => document.visibilityState === "visible",
    onActivity: (fn) => listen(window, ["pointerdown", "keydown", "wheel", "scroll"], fn),
    onVisibility: (fn) => listen(document, ["visibilitychange"], fn),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id as number),
    now: () => Date.now(),
  };
}
