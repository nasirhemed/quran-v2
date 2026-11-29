import { describe, expect, it } from "vitest";
import { KeepAwake, type KeepAwakeEnv } from "@/lib/keepAwake";

function fakeEnv(opts: { refuse?: boolean } = {}) {
  let now = 0;
  let visible = true;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const activity = new Set<() => void>();
  const visibility = new Set<() => void>();
  const sentinels: { released: boolean; release: () => Promise<void> }[] = [];
  let requests = 0;
  const env: KeepAwakeEnv = {
    request: async () => {
      requests++;
      if (opts.refuse) throw new Error("NotAllowedError");
      const s = {
        released: false,
        release: async () => {
          s.released = true;
        },
      };
      sentinels.push(s);
      return s as unknown as WakeLockSentinel;
    },
    isVisible: () => visible,
    onActivity: (fn) => (activity.add(fn), () => activity.delete(fn)),
    onVisibility: (fn) => (visibility.add(fn), () => visibility.delete(fn)),
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn, id: nextId++ };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id) => {
      timers = timers.filter((t) => t.id !== id);
    },
    now: () => now,
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return {
    env,
    sentinels,
    requests: () => requests,
    timers: () => timers.length,
    advance: async (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
      }
      now = end;
      await flush();
    },
    touch: async () => {
      activity.forEach((f) => f());
      await flush();
    },
    hide: async () => {
      visible = false;
      sentinels.forEach((s) => (s.released = true)); // the browser drops the lock
      visibility.forEach((f) => f());
      await flush();
    },
    show: async () => {
      visible = true;
      visibility.forEach((f) => f());
      await flush();
    },
    flush,
  };
}

const IDLE = 10_000;

describe("keep the screen on while reading", () => {
  it("holds the lock while open and lets go on stop", async () => {
    const f = fakeEnv();
    const k = new KeepAwake(f.env, IDLE);
    await f.flush();
    expect(k.held).toBe(true);
    k.stop();
    expect(f.sentinels[0].released).toBe(true);
    expect(f.timers()).toBe(0);
  });

  it("lets the screen sleep after idling, and takes the lock again on a touch", async () => {
    const f = fakeEnv();
    const k = new KeepAwake(f.env, IDLE);
    await f.flush();
    await f.advance(IDLE - 1000);
    await f.touch(); // reading on: the idle time starts again
    await f.advance(IDLE - 1000);
    expect(k.held).toBe(true);
    await f.advance(1000);
    expect(k.held).toBe(false);
    await f.touch();
    expect(k.held).toBe(true);
    expect(f.requests()).toBe(2);
    k.stop();
  });

  it("takes the lock again when the page comes back", async () => {
    const f = fakeEnv();
    const k = new KeepAwake(f.env, IDLE);
    await f.flush();
    await f.hide();
    expect(k.held).toBe(false);
    await f.touch(); // hidden: no request
    expect(f.requests()).toBe(1);
    await f.show();
    expect(k.held).toBe(true);
    k.stop();
  });

  it("does nothing without the API, and survives a refusal", async () => {
    const none = fakeEnv();
    const k1 = new KeepAwake({ ...none.env, request: null }, IDLE);
    expect(k1.held).toBe(false);
    expect(none.timers()).toBe(0);
    k1.stop();

    const f = fakeEnv({ refuse: true });
    const k2 = new KeepAwake(f.env, IDLE);
    await f.flush();
    expect(k2.held).toBe(false);
    await f.touch();
    expect(f.requests()).toBe(2);
    k2.stop();
  });
});
