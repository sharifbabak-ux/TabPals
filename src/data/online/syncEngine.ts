/**
 * Sync engine for online events (docs/PLAN.md "Online architecture").
 *
 * Outbound: a per-event worker drains the outbox in batches (≤ 500 ops, ≤ ~4 MB)
 * with exponential backoff; accepted ops leave the queue, rejected ops are
 * kept with the server's reason. Inbound: a Socket.IO connection delivers
 * ops live; on every (re)connect and at app start the engine catches up via
 * `GET ops?after=lastSeq` until `hasMore` is false. All remote ops go
 * through `applyRemoteOperation`, which never re-queues them.
 *
 * Network and socket access is injected so the engine can be tested against
 * a mocked server and a mock socket.
 */
import { io } from "socket.io-client";
import { getApiBase } from "@/config/online";
import { backoffDelayMs, chunkBySizeAndCount } from "@/domain/syncBackoff";
import { onlineErrorMessage } from "@/domain/onlineErrors";
import { canWriteLedger } from "@/domain/onlinePermissions";
import { db as defaultDb, type TabPalDB } from "../db";
import type { OnlineLink, OnlineRole, OutboxEntry, ServerOp } from "../types";
import { api as defaultApi, ApiError, NetworkError, type PullResult, type RemoteOpEnvelope } from "./apiClient";
import { applyRemoteOperation } from "./applyRemoteOperation";
import { createKeyService, defaultServeDelayMs, type KeyService } from "./keyService";
import { getDevicePublicJwk } from "./keyStore";
import { encryptOutboundOp, findPlaintextLeaks, opNeedsKey } from "./wireCodec";
import { detachOnlineEvent, setOnlineNotice, wipeOnlineEvent } from "./localCleanup";
import { onOutboxChanged } from "./syncSignal";

/** The subset of a Socket.IO client the engine relies on. */
export interface SocketLike {
  connected: boolean;
  on(event: string, listener: (...args: any[]) => void): unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
  close(): unknown;
  /** Re-opens a socket that stopped on its own (server-side disconnect, rejected handshake). */
  connect?(): unknown;
}

export type SocketFactory = (baseUrl: string, token: string) => SocketLike;

export const defaultSocketFactory: SocketFactory = (baseUrl, token) =>
  io(baseUrl, { auth: { token }, transports: ["websocket", "polling"], reconnection: true }) as unknown as SocketLike;

export interface EventSyncState {
  connected: boolean;
  syncing: boolean;
  lastError: string | null;
  /** Bumped when the member/access picture changed (member removed, roles changed, key received) so open screens reload. */
  accessRevision: number;
}

/** Shared, stable object for events without engine state (useSyncExternalStore needs a cached snapshot). */
const IDLE_STATE: EventSyncState = Object.freeze({ connected: false, syncing: false, lastError: null, accessRevision: 0 });

export type RevokeReason = "device-revoked" | "event-purged" | "unauthorized";

export interface SyncEngineDeps {
  db: TabPalDB;
  api: Pick<typeof defaultApi, "pushOps" | "pullOps" | "me" | "addMember" | "putPublicKey" | "getKeyEnvelope" | "awaitingKey" | "postKeyEnvelope">;
  socketFactory: SocketFactory;
  apiBase: () => string;
  /** Pause before answering a key request (0–3 s random by default; tests pass 0). */
  serveDelayMs: () => number;
}

const MAX_BATCH_OPS = 500;

/** Wake-up triggers (visible/focus/pageshow/online) closer together than this are coalesced into one sync. */
export const WAKE_DEBOUNCE_MS = 5_000;

function revokeMessage(reason: RevokeReason, title: string): string {
  switch (reason) {
    case "device-revoked":
      return `دسترسی این دستگاه به رویداد «${title}» قطع شد و نسخه‌ی محلی آن از این دستگاه حذف شد.`;
    case "event-purged":
      return `رویداد «${title}» توسط مدیر از سرور حذف شد و نسخه‌ی محلی آن از این دستگاه پاک شد.`;
    default:
      return `دسترسی شما به رویداد «${title}» دیگر معتبر نیست (رویداد حذف شده یا دسترسی قطع شده است)؛ نسخه‌ی محلی آن از این دستگاه حذف شد.`;
  }
}

/** Higher = more specific; a generic 401 must never overwrite the reason a purge or revoke already named. */
const REVOKE_RANK: Record<RevokeReason, number> = { unauthorized: 0, "device-revoked": 1, "event-purged": 2 };

interface RevocationRecord {
  reason: RevokeReason;
  title: string;
  /** The reason the stored notice was written for (null while nothing was written, e.g. a deliberate purge). */
  noticed: RevokeReason | null;
  finished: boolean;
  done: Promise<void>;
}

export class SyncEngine {
  private deps: SyncEngineDeps;
  private sockets = new Map<string, SocketLike>();
  private states = new Map<string, EventSyncState>();
  private chains = new Map<string, Promise<unknown>>();
  /** Bumped by `detach`/`stop`: work queued before that point is dropped instead of running against a detached event. */
  private epochs = new Map<string, number>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private retryAttempts = new Map<string, number>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private lastWakeAt = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private expectedPurges = new Set<string>();
  private revocations = new Map<string, RevocationRecord>();
  private listeners = new Set<() => void>();
  private unsubscribeSignal: (() => void) | null = null;
  private wakeHandler = () => this.onWake();
  private started = false;
  readonly keys: KeyService;

  constructor(deps: Partial<SyncEngineDeps> = {}) {
    this.deps = {
      db: deps.db ?? defaultDb,
      api: deps.api ?? defaultApi,
      socketFactory: deps.socketFactory ?? defaultSocketFactory,
      apiBase: deps.apiBase ?? getApiBase,
      serveDelayMs: deps.serveDelayMs ?? defaultServeDelayMs
    };
    this.keys = createKeyService({ db: this.deps.db, api: this.deps.api, serveDelayMs: this.deps.serveDelayMs });
  }

  /** Background work must never surface as an unhandled rejection (e.g. the DB closing under it); failures show up via `lastError` and retries. */
  private fire(work: Promise<unknown>): void {
    work.catch(() => undefined);
  }

  // --- lifecycle ----------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unsubscribeSignal = onOutboxChanged((id) => this.fire(this.flush(id)));
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.wakeHandler);
      window.addEventListener("focus", this.wakeHandler);
      window.addEventListener("pageshow", this.wakeHandler);
      window.addEventListener("offline", this.notify);
    }
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.wakeHandler);
    const links = await this.deps.db.onlineLinks.toArray();
    for (const link of links) {
      if (link.status !== "revoked") this.attach(link.localEventId);
    }
  }

  /** Resolves when all work already running or queued has finished (used for graceful shutdown and in tests). */
  async idle(): Promise<void> {
    await Promise.all([...this.chains.values()]);
  }

  stop(): void {
    this.started = false;
    this.unsubscribeSignal?.();
    this.unsubscribeSignal = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.wakeHandler);
      window.removeEventListener("focus", this.wakeHandler);
      window.removeEventListener("pageshow", this.wakeHandler);
      window.removeEventListener("offline", this.notify);
    }
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.wakeHandler);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    this.lastWakeAt = 0;
    for (const id of [...this.sockets.keys()]) this.detach(id);
  }

  /** Starts syncing an event (connects its socket, catches up, drains the outbox). */
  attach(localEventId: string): void {
    if (this.sockets.has(localEventId)) return;
    this.fire((async () => {
      const link = await this.deps.db.onlineLinks.get(localEventId);
      if (!link || link.status === "revoked" || this.sockets.has(localEventId)) return;
      this.states.set(localEventId, { connected: false, syncing: false, lastError: null, accessRevision: 0 });
      let socket: SocketLike;
      try {
        socket = this.deps.socketFactory(this.deps.apiBase(), link.deviceToken);
      } catch {
        this.fire(this.syncNow(localEventId));
        return;
      }
      this.sockets.set(localEventId, socket);
      this.bindSocket(localEventId, socket);
      this.notify();
      this.fire(this.syncNow(localEventId));
    })());
  }

  detach(localEventId: string): void {
    const socket = this.sockets.get(localEventId);
    if (socket) {
      try {
        socket.close();
      } catch {
        // ignore
      }
      this.sockets.delete(localEventId);
    }
    const timer = this.retryTimers.get(localEventId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(localEventId);
    this.retryAttempts.delete(localEventId);
    this.clearReconnect(localEventId);
    this.states.delete(localEventId);
    this.epochs.set(localEventId, (this.epochs.get(localEventId) ?? 0) + 1);
    this.notify();
  }

  /** The admin is about to purge the event on the server: the resulting `event-purged`/401 must keep the local copy. */
  expectPurge(localEventId: string): void {
    this.expectedPurges.add(localEventId);
  }

  cancelExpectedPurge(localEventId: string): void {
    this.expectedPurges.delete(localEventId);
  }

  // --- state for the UI ---------------------------------------------------

  getState(localEventId: string): EventSyncState {
    return this.states.get(localEventId) ?? IDLE_STATE;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify = () => {
    this.listeners.forEach((listener) => listener());
  };

  private patchState(localEventId: string, patch: Partial<EventSyncState>): void {
    const prev = this.getState(localEventId);
    this.states.set(localEventId, { ...prev, ...patch });
    this.notify();
  }

  // --- sockets ------------------------------------------------------------

  private bindSocket(localEventId: string, socket: SocketLike): void {
    socket.on("connect", () => {
      this.clearReconnect(localEventId);
      this.patchState(localEventId, { connected: true });
      // A reconnect may have missed role changes and ops: refresh both.
      this.fire(this.refreshMe(localEventId));
      this.fire(this.syncNow(localEventId));
    });
    socket.on("disconnect", (reason?: string) => {
      this.patchState(localEventId, { connected: false });
      // socket.io does not reconnect after a server-initiated disconnect on its own.
      if (reason === "io server disconnect") this.scheduleReconnect(localEventId, socket);
    });
    socket.on("connect_error", (err: { data?: { code?: string }; message?: string }) => {
      this.patchState(localEventId, { connected: false });
      const code = err?.data?.code;
      if (code === "device-revoked" || code === "unauthorized") this.fire(this.handleRevoked(localEventId, code));
      else this.scheduleReconnect(localEventId, socket);
    });
    socket.on("ops", (payload: { ops?: RemoteOpEnvelope[]; lastSeq?: number }) => this.fire(this.onSocketOps(localEventId, payload)));
    socket.on("roles-changed", () => {
      this.bumpAccess(localEventId);
      this.fire(this.refreshMe(localEventId));
    });
    socket.on("member-removed", (payload: { memberId?: string }) => this.fire(this.onMemberRemoved(localEventId, payload?.memberId)));
    socket.on("key-needed", () => this.fire(this.serveKeyRequests(localEventId)));
    socket.on("key-delivered", () => this.fire(this.receiveKey(localEventId)));
    socket.on("device-revoked", () => this.fire(this.handleRevoked(localEventId, "device-revoked")));
    socket.on("event-purged", () => this.fire(this.handleRevoked(localEventId, "event-purged")));
  }

  private clearReconnect(localEventId: string): void {
    const timer = this.reconnectTimers.get(localEventId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(localEventId);
    this.reconnectAttempts.delete(localEventId);
  }

  /** Manual reconnect with backoff (1 s … 60 s) for the cases socket.io gives up on; one timer per event. */
  private scheduleReconnect(localEventId: string, socket: SocketLike): void {
    if (this.reconnectTimers.has(localEventId) || this.sockets.get(localEventId) !== socket) return;
    const attempts = this.reconnectAttempts.get(localEventId) ?? 0;
    this.reconnectAttempts.set(localEventId, attempts + 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(localEventId);
      if (this.sockets.get(localEventId) !== socket || socket.connected) return;
      try {
        socket.connect?.();
      } catch {
        this.scheduleReconnect(localEventId, socket);
      }
    }, backoffDelayMs(attempts));
    this.reconnectTimers.set(localEventId, timer);
  }

  /** visibilitychange (visible) / focus / pageshow / online: reconnect dead sockets and sync, at most once per WAKE_DEBOUNCE_MS (extra triggers collapse into one trailing run). */
  private onWake(): void {
    if (!this.started) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const wait = this.lastWakeAt + WAKE_DEBOUNCE_MS - Date.now();
    if (wait > 0) {
      if (!this.wakeTimer) {
        this.wakeTimer = setTimeout(() => {
          this.wakeTimer = null;
          this.onWake();
        }, wait);
      }
      return;
    }
    this.lastWakeAt = Date.now();
    this.fire(this.wakeAll());
  }

  private async wakeAll(): Promise<void> {
    const links = await this.deps.db.onlineLinks.toArray();
    await Promise.all(
      links
        .filter((l) => l.status !== "revoked")
        .map((l) => {
          const socket = this.sockets.get(l.localEventId);
          if (socket && !socket.connected) {
            try {
              socket.connect?.();
            } catch {
              // the sync below / the reconnect timer will try again
            }
          }
          return this.syncNow(l.localEventId);
        })
    );
  }

  private bumpAccess(localEventId: string): void {
    this.patchState(localEventId, { accessRevision: this.getState(localEventId).accessRevision + 1 });
  }

  /** Someone was removed: their own devices get `device-revoked`; this covers a lost one and refreshes open member lists. */
  private async onMemberRemoved(localEventId: string, memberId: string | undefined): Promise<void> {
    const link = await this.deps.db.onlineLinks.get(localEventId);
    if (!link || link.status === "revoked") return;
    if (memberId && memberId === link.memberId) {
      await this.handleRevoked(localEventId, "device-revoked");
      return;
    }
    this.bumpAccess(localEventId);
  }

  // --- encryption keys ------------------------------------------------------

  /** Registers this device's public key (existing devices only; new ones send it with create/redeem), then fetches/creates/serves keys. */
  private async refreshKeysLocked(localEventId: string): Promise<void> {
    const { db } = this.deps;
    try {
      let link = await db.onlineLinks.get(localEventId);
      if (!link || link.status === "revoked") return;
      if (!link.publicKeyRegistered) {
        await this.deps.api.putPublicKey(link.deviceToken, await getDevicePublicJwk(db));
        await db.onlineLinks.update(localEventId, { publicKeyRegistered: true });
      }
      if (await this.keys.ensureCreatorKey(localEventId)) this.bumpAccess(localEventId);
      const before = await this.keys.hasUsableKey(localEventId);
      if (!before) {
        const verdict = await this.keys.verifyPendingKey(localEventId);
        if (verdict !== "verified") await this.keys.fetchEnvelope(localEventId);
      }
      if ((await this.keys.hasUsableKey(localEventId)) && !before) this.bumpAccess(localEventId);
      link = await db.onlineLinks.get(localEventId);
      if (await this.keys.hasUsableKey(localEventId)) this.fire(this.serveKeyRequests(localEventId));
    } catch (err) {
      if (err instanceof ApiError && err.isAuthFailure) await this.handleFailure(localEventId, err);
      // other failures: the next sync retries
    }
  }

  /** "key-needed", startup and reconnect: answer devices waiting for the key (runs outside the sync chain — it may pause up to 3 s). */
  async serveKeyRequests(localEventId: string): Promise<void> {
    try {
      const epoch = this.epochs.get(localEventId) ?? 0;
      await this.keys.serveAwaiting(localEventId, () => (this.epochs.get(localEventId) ?? 0) === epoch);
    } catch (err) {
      if (err instanceof ApiError && err.isAuthFailure) await this.handleFailure(localEventId, err);
    }
  }

  /** "key-delivered" (or no key yet): fetch our envelope, then unblock queued encrypted writes. */
  async receiveKey(localEventId: string): Promise<void> {
    await this.exclusive(localEventId, async () => {
      try {
        // The event's keyCheck must be known before an envelope can be verified.
        await this.catchUpLocked(localEventId);
        const verdict = await this.keys.fetchEnvelope(localEventId);
        if (verdict === "stored") {
          this.bumpAccess(localEventId);
          await this.flushLocked(localEventId);
          this.fire(this.serveKeyRequests(localEventId));
        } else {
          this.bumpAccess(localEventId);
        }
      } catch (err) {
        await this.handleFailure(localEventId, err);
      }
    });
  }

  private async onSocketOps(localEventId: string, payload: { ops?: RemoteOpEnvelope[] }): Promise<void> {
    const ops = payload?.ops ?? [];
    if (ops.length === 0) return;
    await this.exclusive(localEventId, async () => {
      const link = await this.deps.db.onlineLinks.get(localEventId);
      if (!link || link.status === "revoked") return;
      const sorted = [...ops].sort((a, b) => a.seq - b.seq);
      if (sorted[0].seq > link.lastSeq + 1) {
        // A gap: some ops were missed — fetch them in order instead.
        await this.catchUpLocked(localEventId);
        return;
      }
      for (const envelope of sorted) {
        if ((await this.applyEnvelope(localEventId, envelope)) === "purged") return;
      }
      await this.verifyKeyAfterInbound(localEventId);
    });
  }

  // --- serialisation ------------------------------------------------------

  /** Runs `fn` after everything previously queued for this event (push, pull and socket ops never interleave). */
  private exclusive<T>(localEventId: string, fn: () => Promise<T>): Promise<T | undefined> {
    const prev = this.chains.get(localEventId) ?? Promise.resolve();
    const epoch = this.epochs.get(localEventId) ?? 0;
    const run = async () => (this.epochs.get(localEventId) ?? 0) === epoch ? fn() : undefined;
    const next = prev.then(run, run);
    this.chains.set(
      localEventId,
      next.catch(() => undefined)
    );
    return next;
  }

  // --- public operations --------------------------------------------------

  /** Catch up on inbound ops, then drain the outbox. */
  async syncNow(localEventId: string): Promise<void> {
    await this.exclusive(localEventId, async () => {
      this.patchState(localEventId, { syncing: true });
      try {
        await this.catchUpLocked(localEventId);
        await this.refreshKeysLocked(localEventId);
        await this.flushLocked(localEventId);
      } finally {
        this.patchState(localEventId, { syncing: false });
        await this.ensureRetry(localEventId);
      }
    });
  }

  async syncAll(): Promise<void> {
    const links = await this.deps.db.onlineLinks.toArray();
    await Promise.all(links.filter((l) => l.status !== "revoked").map((l) => this.syncNow(l.localEventId)));
  }

  /** Drain the outbox only. */
  async flush(localEventId: string): Promise<void> {
    await this.exclusive(localEventId, async () => {
      this.patchState(localEventId, { syncing: true });
      try {
        await this.flushLocked(localEventId);
      } finally {
        this.patchState(localEventId, { syncing: false });
        await this.ensureRetry(localEventId);
      }
    });
  }

  /** Resolves true when the catch-up finished, false when it failed (the error is in `lastError` and a retry is scheduled) or the device lost access. */
  async catchUp(localEventId: string): Promise<boolean> {
    return (await this.exclusive(localEventId, () => this.catchUpLocked(localEventId))) === true;
  }

  /** "تلاش دوباره": clears rejections so the treasurer can resend (e.g. after a role change) and forces a sync. */
  async retryRejected(localEventId: string): Promise<void> {
    await this.deps.db.outbox
      .where("localEventId")
      .equals(localEventId)
      .filter((row) => Boolean(row.rejected))
      .modify({ rejected: null, attempts: 0, lastError: null });
    await this.syncNow(localEventId);
  }

  async refreshMe(localEventId: string): Promise<void> {
    const link = await this.deps.db.onlineLinks.get(localEventId);
    if (!link || link.status === "revoked") return;
    try {
      const me = await this.deps.api.me(link.deviceToken);
      await this.deps.db.onlineLinks.update(localEventId, { roles: me.roles as OnlineRole[], deviceId: me.deviceId });
      this.notify();
      // New role may unblock queued ops.
      this.fire(this.flush(localEventId));
    } catch (err) {
      await this.handleFailure(localEventId, err);
    }
  }

  // --- inbound ------------------------------------------------------------

  private async applyEnvelope(localEventId: string, envelope: RemoteOpEnvelope): Promise<string> {
    const result = await applyRemoteOperation(localEventId, envelope, this.deps.db);
    if (result === "purged") await this.handleRevoked(localEventId, "event-purged");
    return result;
  }

  /** A key taken from an invite link is verified as soon as the event's keyCheck has arrived. */
  private async verifyKeyAfterInbound(localEventId: string): Promise<void> {
    const row = await this.deps.db.eventKeys.get(localEventId);
    if (!row || row.verified) return;
    const verdict = await this.keys.verifyPendingKey(localEventId);
    if (verdict === "verified") {
      this.bumpAccess(localEventId);
      this.fire(this.flush(localEventId));
      this.fire(this.serveKeyRequests(localEventId));
    } else if (verdict === "rejected") {
      this.bumpAccess(localEventId);
      // the wrong key is gone: ask the others for a real one
      this.fire(this.receiveKey(localEventId));
    }
  }

  private async catchUpLocked(localEventId: string): Promise<boolean> {
    try {
      for (;;) {
        const link = await this.deps.db.onlineLinks.get(localEventId);
        if (!link || link.status === "revoked") return false;
        const page: PullResult = await this.deps.api.pullOps(link.deviceToken, link.serverEventId, link.lastSeq, MAX_BATCH_OPS);
        for (const envelope of page.ops) {
          if ((await this.applyEnvelope(localEventId, envelope)) === "purged") return false;
        }
        // Even an empty page may move the cursor (e.g. only our own ops).
        const fresh = await this.deps.db.onlineLinks.get(localEventId);
        if (fresh && page.lastSeq > fresh.lastSeq && page.ops.length === 0) await this.deps.db.onlineLinks.update(localEventId, { lastSeq: page.lastSeq });
        if (!page.hasMore) break;
      }
      await this.verifyKeyAfterInbound(localEventId);
      // Only the timer: the backoff attempts reset once the outbox drained too (a failing push must not retry at 1 s forever).
      this.clearRetryTimer(localEventId);
      this.patchState(localEventId, { lastError: null });
      return true;
    } catch (err) {
      await this.handleFailure(localEventId, err);
      return false;
    }
  }

  // --- outbound -----------------------------------------------------------

  /** Registers event members that the server does not know yet (needed before they can be invited). */
  async registerMembers(localEventId: string): Promise<void> {
    const link = await this.deps.db.onlineLinks.get(localEventId);
    if (!link || link.status === "revoked" || !canWriteLedger(link.roles)) return;
    const registered = new Set(link.registeredPersonIds ?? []);
    const members = await this.deps.db.eventMembers.where("eventId").equals(localEventId).filter((m) => m.active && !m.deleted).toArray();
    for (const member of members) {
      if (registered.has(member.personId)) continue;
      const person = await this.deps.db.persons.get(member.personId);
      if (!person) continue;
      const displayName = `${person.firstName} ${person.lastName}`.trim().slice(0, 80) || person.firstName;
      try {
        await this.deps.api.addMember(link.deviceToken, link.serverEventId, { memberId: member.personId, displayName });
      } catch (err) {
        if (!(err instanceof ApiError && err.code === "member-exists")) throw err;
      }
      registered.add(member.personId);
      await this.deps.db.onlineLinks.update(localEventId, { registeredPersonIds: [...registered] });
    }
  }

  private async flushLocked(localEventId: string): Promise<void> {
    let link = await this.deps.db.onlineLinks.get(localEventId);
    if (!link || link.status === "revoked") return;
    try {
      await this.registerMembers(localEventId);

      let blockedCount = 0;
      for (;;) {
        link = await this.deps.db.onlineLinks.get(localEventId);
        if (!link || link.status === "revoked") return;
        const key = (await this.deps.db.eventKeys.get(localEventId)) ?? null;
        const usable = key?.verified ? key.key : null;
        const queued = await this.deps.db.outbox
          .where("localEventId")
          .equals(localEventId)
          .filter((row) => !row.rejected)
          .sortBy("order");
        // Ops that need the event key wait (in order) until it arrives; later ops on the same record wait behind them.
        const blockedRecords = new Set<string>();
        const sendable: OutboxEntry[] = [];
        blockedCount = 0;
        for (const row of queued) {
          const record = `${row.op.entity}|${row.op.entityId}`;
          if ((opNeedsKey(row.op) && !usable) || blockedRecords.has(record)) {
            blockedRecords.add(record);
            blockedCount++;
          } else {
            sendable.push(row);
          }
        }
        if (sendable.length === 0) break;
        const [batch] = chunkBySizeAndCount(sendable, (row) => JSON.stringify(row.op).length, MAX_BATCH_OPS);
        await this.pushBatch(link, batch, usable);
      }

      const current = await this.deps.db.onlineLinks.get(localEventId);
      if (current && current.status === "uploading" && blockedCount === 0) await this.deps.db.onlineLinks.update(localEventId, { status: "online" });
      if (blockedCount === 0) this.clearRetry(localEventId);
      else this.clearRetryTimer(localEventId);
      this.patchState(localEventId, { lastError: null });
    } catch (err) {
      await this.handleFailure(localEventId, err);
    }
  }

  private async pushBatch(link: OnlineLink, batch: OutboxEntry[], eventKey: CryptoKey | null): Promise<void> {
    const { db } = this.deps;

    // Encrypt, then refuse anything that would still leave as plaintext.
    const outgoing: { row: OutboxEntry; op: ServerOp }[] = [];
    const refused: OutboxEntry[] = [];
    for (const row of batch) {
      const op = eventKey ? await encryptOutboundOp(row.op, eventKey, link.serverEventId) : row.op;
      if (findPlaintextLeaks(op).length > 0) refused.push(row);
      else outgoing.push({ row, op });
    }
    if (refused.length > 0) {
      await db.transaction("rw", db.outbox, async () => {
        for (const row of refused) {
          await db.outbox.update(row.order!, { rejected: { reason: "plaintext-blocked", message: "این تغییر شامل اطلاعات رمزنشده‌ی خصوصی بود و ارسال نشد." }, attempts: row.attempts + 1, lastError: "plaintext-blocked" });
        }
      });
    }
    if (outgoing.length === 0) return;
    batch = outgoing.map((o) => o.row);

    let result;
    try {
      result = await this.deps.api.pushOps(link.deviceToken, link.serverEventId, outgoing.map((o) => o.op));
    } catch (err) {
      if (err instanceof ApiError && (err.code === "invalid-field" || err.code === "payload-too-large" || err.code === "bad-request")) {
        // The request itself is unacceptable: keep the ops, flagged, so the loop cannot spin forever.
        await db.transaction("rw", db.outbox, async () => {
          for (const row of batch) await db.outbox.update(row.order!, { rejected: { reason: err.code, message: err.message }, attempts: row.attempts + 1, lastError: err.message });
        });
        return;
      }
      await db.transaction("rw", db.outbox, async () => {
        for (const row of batch) await db.outbox.update(row.order!, { attempts: row.attempts + 1, lastError: err instanceof Error ? err.message : "error" });
      });
      throw err;
    }

    const acceptedIds = new Set(result.accepted.map((a) => a.opId));
    const rejected = new Map(result.rejected.map((r) => [r.opId, r]));
    await db.transaction("rw", db.outbox, db.appliedRemoteOps, async () => {
      for (const row of batch) {
        if (acceptedIds.has(row.opId)) {
          const seq = result.accepted.find((a) => a.opId === row.opId)?.seq ?? null;
          // Remember it so the socket echo / catch-up of our own op is skipped.
          await db.appliedRemoteOps.put({ localEventId: row.localEventId, opId: row.opId, seq, appliedAt: new Date().toISOString() });
          await db.outbox.delete(row.order!);
        } else {
          const rej = rejected.get(row.opId);
          const reason = rej?.reason ?? "bad-op";
          await db.outbox.update(row.order!, {
            rejected: { reason, message: onlineErrorMessage(reason, rej?.message) },
            attempts: row.attempts + 1,
            lastError: rej?.message ?? reason
          });
        }
      }
    });
  }

  // --- failures -----------------------------------------------------------

  private clearRetryTimer(localEventId: string): void {
    const timer = this.retryTimers.get(localEventId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(localEventId);
  }

  private clearRetry(localEventId: string): void {
    this.clearRetryTimer(localEventId);
    this.retryAttempts.delete(localEventId);
  }

  /** While changes are still queued (not rejected) for a linked, attached event, a retry is always scheduled (at most one timer). */
  private async ensureRetry(localEventId: string): Promise<void> {
    try {
      if (this.retryTimers.has(localEventId) || !this.sockets.has(localEventId)) return;
      const link = await this.deps.db.onlineLinks.get(localEventId);
      if (!link || link.status === "revoked") return;
      const pending = await this.deps.db.outbox.where("localEventId").equals(localEventId).filter((row) => !row.rejected).count();
      if (pending > 0 && this.sockets.has(localEventId)) this.scheduleRetry(localEventId);
    } catch {
      // DB closing: nothing to schedule
    }
  }

  private async handleFailure(localEventId: string, err: unknown): Promise<void> {
    if (err instanceof ApiError && err.isAuthFailure) {
      await this.handleRevoked(localEventId, err.code === "device-revoked" ? "device-revoked" : "unauthorized");
      return;
    }
    const message = err instanceof ApiError || err instanceof NetworkError ? err.message : onlineErrorMessage(null);
    this.patchState(localEventId, { lastError: message });
    this.scheduleRetry(localEventId);
  }

  private scheduleRetry(localEventId: string): void {
    if (this.retryTimers.has(localEventId) || !this.sockets.has(localEventId)) return;
    const attempts = this.retryAttempts.get(localEventId) ?? 0;
    this.retryAttempts.set(localEventId, attempts + 1);
    const timer = setTimeout(() => {
      this.retryTimers.delete(localEventId);
      this.fire(this.syncNow(localEventId));
    }, backoffDelayMs(attempts));
    this.retryTimers.set(localEventId, timer);
  }

  /**
   * Device revoked / event purged / token no longer valid: wipe the local event (unless the admin purged it deliberately) and tell the user.
   * One revocation record per event is the single source of truth for the notice: the socket `event-purged`, a purged-op in a pull and a
   * 401 from a concurrent request all arrive for the same purge in any order; the most specific reason wins, even if it arrives late.
   */
  async handleRevoked(localEventId: string, reason: RevokeReason): Promise<void> {
    const { db } = this.deps;
    // Reading the link is async: another path may register (or even finish) the revocation meanwhile, so decide after it.
    const link = await db.onlineLinks.get(localEventId);
    let rec = this.revocations.get(localEventId);
    // A finished record while a live link exists again means the event was re-joined: this is a fresh revocation.
    if (rec?.finished && link) rec = undefined;
    if (!rec) {
      if (!link) return;
      const title = (await db.events.get(localEventId))?.title ?? "";
      rec = this.revocations.get(localEventId);
      if (!rec) {
        const fresh: RevocationRecord = { reason, title, noticed: null, finished: false, done: Promise.resolve() };
        this.revocations.set(localEventId, fresh);
        fresh.done = this.runRevocation(localEventId, fresh);
        rec = fresh;
      }
    }
    if (REVOKE_RANK[reason] > REVOKE_RANK[rec.reason]) rec.reason = reason;
    await rec.done;
    // A more specific reason arrived after the notice was written (e.g. a 401 won the race against `event-purged`): correct it.
    if (rec.noticed !== null && rec.noticed !== rec.reason) {
      rec.noticed = rec.reason;
      await setOnlineNotice(revokeMessage(rec.reason, rec.title), db);
    }
  }

  private async runRevocation(localEventId: string, rec: RevocationRecord): Promise<void> {
    const { db } = this.deps;
    try {
      this.detach(localEventId);
      if (this.expectedPurges.has(localEventId)) {
        this.expectedPurges.delete(localEventId);
        await detachOnlineEvent(localEventId, db);
        return;
      }
      await db.onlineLinks.update(localEventId, { status: "revoked" });
      await wipeOnlineEvent(localEventId, db);
      rec.noticed = rec.reason;
      await setOnlineNotice(revokeMessage(rec.reason, rec.title), db);
    } finally {
      rec.finished = true;
    }
  }
}

export const syncEngine = new SyncEngine();
