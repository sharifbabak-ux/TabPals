/**
 * FIX-A: timeouts, periodic retry, wake-up triggers and socket reconnects of the sync engine
 * (real engine + real apiClient with a stubbed fetch, fake timers).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db";
import { REQUEST_TIMEOUTS_MS } from "./apiClient";
import { SyncEngine, WAKE_DEBOUNCE_MS, type SocketLike } from "./syncEngine";

class FakeSocket implements SocketLike {
  connected = false;
  connectCalls = 0;
  handlers = new Map<string, ((...a: any[]) => void)[]>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...a: any[]) => void) { // eslint-disable-line @typescript-eslint/no-explicit-any
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener]);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const h of this.handlers.get(event) ?? []) h(...args);
  }
  connect() {
    this.connectCalls++;
    return this;
  }
  close() {
    this.connected = false;
  }
}

const savedTimeouts = { ...REQUEST_TIMEOUTS_MS };
let engine: SyncEngine;
let socket: FakeSocket;
let fetchMock: ReturnType<typeof vi.fn>;
let pushCalls: number;
let hangPush: number; // number of upcoming push requests that never resolve
let failPush: boolean;

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

async function seed(opts: { queued?: boolean } = {}) {
  await Promise.all(db.tables.filter((t) => t.name !== "messageTemplates").map((t) => t.clear()));
  await db.onlineLinks.put({ localEventId: "E1", serverEventId: "E1", memberId: "P1", roles: ["admin", "treasurer"], deviceToken: "t", lastSeq: 0, status: "online", publicKeyRegistered: true, createdAt: "x" });
  if (opts.queued) await queueOp("op1");
}
async function queueOp(id: string) {
  await db.outbox.add({ opId: id, localEventId: "E1", op: { id, entity: "events", entityId: "E1", type: "update", changes: {}, timestamp: 1, deviceId: "d1" }, attempts: 0, lastError: null, createdAt: "x", rejected: null });
}
const outboxCount = () => db.outbox.where("localEventId").equals("E1").count();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  REQUEST_TIMEOUTS_MS.default = 1_000;
  REQUEST_TIMEOUTS_MS.push = 3_000;
  pushCalls = 0;
  hangPush = 0;
  failPush = false;
  socket = new FakeSocket();
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/ops") && init?.method === "POST") {
      pushCalls++;
      if (hangPush > 0) {
        hangPush--;
        return new Promise<Response>(() => undefined); // never resolves, ignores the abort signal
      }
      if (failPush) return Promise.reject(new TypeError("network"));
      const ops = (JSON.parse(String(init.body)) as { ops: { id: string }[] }).ops;
      return json({ accepted: ops.map((o, i) => ({ opId: o.id, seq: i + 1 })), rejected: [], lastSeq: ops.length });
    }
    if (url.includes("/ops?after=")) return json({ ops: [], lastSeq: 0, hasMore: false });
    return json({ error: { code: "not-found", message: "x" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  engine = new SyncEngine({ db, socketFactory: () => socket, serveDelayMs: () => 0 });
});

afterEach(async () => {
  engine.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.assign(REQUEST_TIMEOUTS_MS, savedTimeouts);
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

const realSetTimeout = globalThis.setTimeout;
const realWait = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

/** Advances fake time in steps, yielding to the real event loop in between (fake-indexeddb needs real macrotasks). */
async function tick(ms: number): Promise<void> {
  const step = ms > 5_000 ? 1_000 : 100;
  for (let done = 0; done < ms; done += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - done));
    await realWait(4);
  }
  await realWait(30);
}

describe("request timeouts and retry", () => {
  it("aborts a push that never resolves, frees the chain, and a retry flushes the outbox", async () => {
    await seed({ queued: true });
    hangPush = 1;
    engine.attach("E1");
    await tick(100); // first sync starts; the push hangs
    expect(pushCalls).toBe(1);
    expect(engine.getState("E1").syncing).toBe(true);
    await tick(3_000); // push timeout
    expect(engine.getState("E1").syncing).toBe(false);
    expect(engine.getState("E1").lastError).toBeTruthy();
    expect(await outboxCount()).toBe(1);
    await tick(2_000); // backoff retry (≤ ~1.2 s) → push succeeds
    expect(pushCalls).toBe(2);
    expect(await outboxCount()).toBe(0);
    expect(engine.getState("E1").lastError).toBeNull();
  });

  it("periodic retry sends a queued change once the connection recovers", async () => {
    await seed({ queued: true });
    failPush = true;
    engine.attach("E1");
    await tick(100);
    expect(await outboxCount()).toBe(1);
    await tick(30_000);
    expect(pushCalls).toBeGreaterThan(1); // kept retrying while offline
    failPush = false;
    await tick(70_000); // backoff is capped at ~60 s (+jitter)
    expect(await outboxCount()).toBe(0);
  });

  it("leaves no timers when the queue is empty, the event is detached/revoked, or the engine stops", async () => {
    await seed({ queued: true });
    engine.attach("E1");
    await tick(100);
    expect(await outboxCount()).toBe(0);
    await tick(100);
    expect(vi.getTimerCount()).toBe(0);

    // queued change that keeps failing → timer exists; detach clears it
    failPush = true;
    await queueOp("op2");
    await engine.flush("E1");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    engine.detach("E1");
    expect(vi.getTimerCount()).toBe(0);

    // revoked link: no retry is scheduled
    engine.attach("E1");
    await tick(100);
    await db.onlineLinks.update("E1", { status: "revoked" });
    engine.detach("E1");
    await engine.flush("E1");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the retry timer on stop()", async () => {
    await seed({ queued: true });
    failPush = true;
    await engine.start();
    await tick(100);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    engine.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("wake-up triggers", () => {
  async function started() {
    await seed();
    await engine.start();
    await tick(100);
    fetchMock.mockClear();
    socket.connectCalls = 0;
  }
  const pulls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes("/ops?after=")).length;

  it("visibilitychange, focus, pageshow and online coalesce into one sync and reconnect a dead socket", async () => {
    await started();
    await tick(WAKE_DEBOUNCE_MS + 1);
    fetchMock.mockClear();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    await tick(100);
    expect(pulls()).toBe(1);
    expect(socket.connectCalls).toBe(1);
    // the swallowed triggers run once, after the debounce window
    await tick(WAKE_DEBOUNCE_MS);
    expect(pulls()).toBe(2);
  });

  it("does not reconnect a connected socket and does nothing while the page is hidden", async () => {
    await started();
    await tick(WAKE_DEBOUNCE_MS + 1);
    fetchMock.mockClear();
    socket.connected = true;
    window.dispatchEvent(new Event("focus"));
    await tick(100);
    expect(pulls()).toBe(1);
    expect(socket.connectCalls).toBe(0);

    await tick(WAKE_DEBOUNCE_MS + 1);
    fetchMock.mockClear();
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await tick(WAKE_DEBOUNCE_MS * 2);
    expect(pulls()).toBe(0);
  });
});

describe("socket reconnect", () => {
  async function started() {
    await seed();
    await engine.start();
    await tick(100);
    socket.connectCalls = 0;
  }

  it("reconnects after 'io server disconnect' with growing backoff, stops once connected", async () => {
    await started();
    socket.emit("disconnect", "io server disconnect");
    expect(socket.connectCalls).toBe(0);
    await tick(1_300);
    expect(socket.connectCalls).toBe(1);
    socket.emit("connect_error", { message: "x" }); // still down → next, longer attempt
    await tick(1_000);
    expect(socket.connectCalls).toBe(1);
    await tick(2_000);
    expect(socket.connectCalls).toBe(2);
    socket.connected = true;
    socket.emit("connect");
    await tick(120_000);
    expect(socket.connectCalls).toBe(2);
  });

  it("does not reconnect for transport-level disconnects handled by socket.io", async () => {
    await started();
    socket.emit("disconnect", "transport close");
    await tick(70_000);
    expect(socket.connectCalls).toBe(0);
  });

  it("does not reconnect after revoked/unauthorized connect errors", async () => {
    for (const code of ["device-revoked", "unauthorized"]) {
      await seed();
      engine = new SyncEngine({ db, socketFactory: () => (socket = new FakeSocket()), serveDelayMs: () => 0 });
      await engine.start();
      await tick(100);
      socket.emit("connect_error", { data: { code } });
      await tick(70_000);
      expect(socket.connectCalls).toBe(0);
      engine.stop();
    }
  });
});
