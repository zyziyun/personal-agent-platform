/**
 * Sandbox browser lifecycle: one state machine that decides when the sandbox's
 * Chromium must stay awake and when its memory may be released.
 *
 * Scope is deliberately narrow. Only Chromium is released: the container, Codex,
 * the terminal, code-server and Jupyter are never stopped here, and this module
 * never talks to Docker itself. It aggregates five reasons a browser must stay up
 * (agent turns, human viewers, in-flight proxied browser traffic, holds, pins)
 * and, once all of them are gone for `idleMs`, snapshots the browser and releases
 * it through an injected runtime. The next caller that reserves a lease and
 * awaits `ready()` gets the browser rebuilt from that snapshot.
 *
 * Two invariants keep this safe under concurrency:
 *  - A snapshot failure never stops the browser; a stop failure is reported, not
 *    retried blindly against a browser we cannot account for.
 *  - Leases are re-checked after the snapshot and before the stop, so a lease that
 *    arrives mid-snapshot cancels the stop instead of losing the user's session.
 *
 * `status()` is a pure in-memory read: it never wakes the browser and never
 * extends the idle deadline, so a status poll cannot keep the browser alive.
 *
 * The holders live in their own tables (`leases.ts`, `viewers.ts`, `pins.ts`),
 * the pure verdicts over a probe or a snapshot in `probes.ts`, and the runtime
 * contract in `runtime.ts`; this file is the state machine that ties them together.
 */

import { t } from "../../i18n/index.js";
import type {
  BrowserLifecycleState,
  BrowserLifecycleStatus,
  LeaseSummary,
  LifecycleErrorCode,
  PinLease,
  SnapshotWarning,
  ViewerLease,
} from "../types.js";
import type {
  LifecycleClock,
  LifecycleEventType,
  LifecycleLogger,
  LifecycleEvent,
  WakeFailureReason,
} from "./events.js";
import { LeaseTable } from "./leases.js";
import { blockMessage, errorMessage, sanitizeDetail } from "./messages.js";
import { DEFAULTS } from "./options.js";
import type { BrowserLifecycleOptions, Lease, LeaseKind, SleepOutcome, SleepVerdict } from "./options.js";
import { PinTable } from "./pins.js";
import { observeRuntimeStatus, runReconcile } from "./reconcile.js";
import { LifecycleFields } from "./state.js";
import type { LifecycleOps } from "./state.js";
import { OneShotTimer } from "./timer.js";
import { runWake, sleepCycle } from "./transitions.js";
import { ViewerTable } from "./viewers.js";

/**
 * Owns the awake/idle/snapshotting/asleep/restoring/error state for one sandbox
 * browser. All methods are safe to call concurrently; sleep and wake are
 * single-flight, and `ready()` is the only call that can bring the browser back.
 */
export class BrowserLifecycle {
  /** Shared with the delegates in `reconcile.ts` and `transitions.ts`. */
  #s: LifecycleFields;
  #ops: LifecycleOps = {
    fail: (code, raw) => this.#fail(code, raw),
    clearError: () => this.#clearError(),
    errorText: () => this.#errorText(),
    setState: (next) => this.#setState(next),
    emit: (type, message, reason) => this.#emit(type, message, reason),
    cancelIdle: () => this.#cancelIdle(),
    cancelRetry: () => this.#cancelRetry(),
    scheduleIdle: () => this.#scheduleIdle(),
    scheduleRetry: () => this.#scheduleRetry(),
    armExpiry: () => this.#armExpiry(),
    hasHolders: () => this.#hasHolders(),
    resumeUsable: () => this.#resumeUsable(),
    reconcile: () => this.#reconcile(),
    waitExclusive: () => this.#waitExclusive(),
    status: () => this.status(),
  };
  #clock: LifecycleClock;
  #log: LifecycleLogger;
  #onEvent: ((event: LifecycleEvent) => void) | undefined;
  #enabled: boolean;
  #idleMs: number;
  #releaseWhenIdle: boolean;
  #viewerTtlMs: number;
  #retryDelayMs: number;
  #since: number;

  #leases = new LeaseTable();
  #viewers: ViewerTable;
  #pins = new PinTable();

  #idleTimer: OneShotTimer;
  #idleDeadline: number | null = null;
  #retryTimer: OneShotTimer;
  /** Re-evaluates holders when the earliest viewer/pin lease expires. */
  #expiryTimer: OneShotTimer;

  /** Bumped on every container stop, so a reconcile from before it cannot vouch for after. */
  #containerGen = 0;
  /** Held by `runExclusive`; wake/restore and sleep cycles wait for it. */
  #exclusive: Promise<void> | null = null;

  #nextId: () => string;
  #seq = 0;

  constructor(opts: BrowserLifecycleOptions) {
    this.#s = new LifecycleFields(opts);
    this.#clock = this.#s.clock;
    this.#log = this.#s.log;
    this.#onEvent = opts.onEvent;
    this.#enabled = this.#s.enabled;
    this.#idleMs = Math.max(0, opts.idleMs ?? DEFAULTS.idleMs);
    this.#releaseWhenIdle = opts.releaseWhenIdle ?? DEFAULTS.releaseWhenIdle;
    this.#viewerTtlMs = Math.max(0, opts.viewerTtlMs ?? DEFAULTS.viewerTtlMs);
    this.#retryDelayMs = Math.max(0, opts.retryDelayMs ?? DEFAULTS.retryDelayMs);
    this.#nextId = opts.newId ?? (() => `lease-${++this.#seq}`);
    this.#viewers = new ViewerTable(this.#viewerTtlMs);
    this.#idleTimer = new OneShotTimer(this.#clock);
    this.#retryTimer = new OneShotTimer(this.#clock);
    this.#expiryTimer = new OneShotTimer(this.#clock);
    // An idle browser with nothing holding it: arm the countdown immediately so a
    // freshly started control plane releases a browser nobody is using.
    this.#since = this.#clock.now();
    if (this.#enabled) this.#scheduleIdle();
  }

  // ------------------------------------------------------------- status API

  /**
   * Pure in-memory read. Never contacts the runtime, never wakes the browser and
   * never moves the idle deadline, so polling this is free and cannot keep the
   * browser alive.
   */
  status(): BrowserLifecycleStatus {
    const now = this.#clock.now();
    return {
      enabled: this.#enabled,
      resident: !this.#releaseWhenIdle,
      state: this.#s.state,
      idleDeadline: this.#idleDeadline,
      since: this.#since,
      epoch: this.#s.epoch,
      leases: this.#leaseSummary(now),
      pins: this.#pins.live(now),
      lastError: this.#errorText(),
      lastErrorCode: this.#s.lastErrorCode,
      snapshotAt: this.#s.snapshotAt,
      restoredSnapshotAt: this.#s.restoredSnapshotAt,
      restorePending: this.#s.pendingRestore,
      lastSnapshotWarnings: this.#s.warningReason
        ? [
            {
              code: this.#s.warningReason as SnapshotWarning["code"],
              message: blockMessage(this.#s.warningReason) ?? errorMessage("snapshot_blocked"),
              tabIndex: null,
            },
          ]
        : this.#s.warnings,
      unrestoredTabCount: this.#s.unrestoredTabCount,
      browserRunning: this.#s.browserRunning,
      probedAt: this.#s.probedAt,
      snapshotSchema: this.#s.snapshotSchema,
      snapshotHasStorage: this.#s.snapshotHasStorage,
      storageCounts: this.#s.storageCounts,
      transitionBusy: this.#s.transitionBusy,
    };
  }

  /**
   * Refresh the physical view of the browser without waking it, and reconcile the
   * displayed state when it disagrees with reality (the usual case after a control
   * plane restart, or after an out-of-band stop). Read-only by construction.
   */
  observeRuntime(): Promise<BrowserLifecycleStatus> {
    return observeRuntimeStatus(this.#s, this.#ops);
  }

  /**
   * One-shot read-only reconcile, awaited by every real browser use.
   *
   * A delivered browser is only handed over once a probe has *confirmed* three
   * things: a running Chromium, exact ownership attribution, and no restore still
   * owed by another process (including a previous control plane that is still in
   * the middle of a stop/restore - the cross-process lock reports that as
   * `transitionBusy`, and this waits for it to clear within a bounded budget).
   *
   * Coalesced: concurrent callers share one probe. A failure is remembered and
   * re-thrown on every later `ready()` until a probe succeeds, so an inconclusive
   * first look can never be mistaken for "the browser is fine". `status()` never
   * calls this, so a read-only poll neither reconciles nor wakes anything.
   */
  #reconcile(): Promise<void> {
    if (this.#s.reconciled) return this.#s.reconciled;
    const gen = this.#containerGen;
    const promise = runReconcile(this.#s, this.#ops).then(
      () => {
        // Proven again, unless the container stopped while the probe was out.
        if (gen === this.#containerGen) this.#s.unproven = false;
      },
      (err) => {
        // A failed barrier must not be cached as done: drop the memo so the next
        // ready() tries again, and keep a stable, secret-free code surfaced.
        if (this.#s.reconciled === promise) this.#s.reconciled = null;
        throw err;
      },
    );
    this.#s.reconciled = promise;
    return promise;
  }

  // ---------------------------------------------------------------- leasing

  /**
   * Synchronously register a hold. Returns immediately so a caller can claim
   * before any `await` (this is what keeps two concurrent submissions from both
   * seeing an unheld browser). Use `ready()` before actually using the browser.
   */
  reserve(kind: LeaseKind): Lease {
    this.#assertUsable();
    const id = this.#nextId();
    this.#leases.add(id, kind, this.#clock.now());
    this.#onHolderAdded();
    this.#emit("lease.reserved", `${kind} lease reserved`);
    let released = false;
    return {
      id,
      kind,
      release: () => {
        if (released) return;
        released = true;
        this.release(id);
      },
    };
  }

  /** Release a lease by id. Unknown or already-released ids are ignored. */
  release(id: string): void {
    if (!this.#leases.delete(id)) return;
    this.#emit("lease.released", "lease released");
    this.#onHolderRemoved();
  }

  /**
   * Register or refresh a viewer hold. The caller is a visible browser panel in
   * a specific window; a viewer that stops heartbeating expires on its own.
   *
   * `generation` is the incarnation the caller believes it holds. A heartbeat
   * from an incarnation that was already released is ignored, so a late message
   * cannot resurrect a cancelled lease; a panel that remounts passes a higher
   * generation and is accepted immediately (fast tab switches stay cheap).
   * Returns the accepted lease, or null when the heartbeat was stale.
   */
  touchViewer(id: string, sessionId: string, generation = 0): ViewerLease | null {
    this.#assertUsable();
    const touched = this.#viewers.touch(id, sessionId, generation, this.#clock.now());
    switch (touched.kind) {
      case "stale":
        this.#emit("viewer.touched", "stale viewer heartbeat ignored");
        return null;
      case "tombstoned":
        this.#emit("viewer.touched", "heartbeat after release ignored");
        return null;
      case "refreshed":
        this.#emit("viewer.touched", touched.rejoined ? "viewer rejoined" : "viewer heartbeat");
        this.#armExpiry();
        return touched.lease;
      case "joined":
        this.#onHolderAdded();
        this.#emit("viewer.touched", "viewer joined");
        this.#armExpiry();
        return touched.lease;
    }
  }

  /**
   * Drop a viewer lease. When `generation` is supplied it is the incarnation the
   * caller believes it held: a release that arrives late (after the panel
   * remounted and claimed a newer generation) must not drop the newer lease, and
   * a release for an incarnation the server no longer tracks is still recorded as
   * a tombstone so a late heartbeat cannot resurrect it.
   */
  releaseViewer(id: string, generation?: number, sessionId?: string): void {
    const released = this.#viewers.release(id, generation, sessionId, this.#clock.now());
    if (released === "none") return;
    if (released === "stale") {
      this.#emit("lease.released", "stale viewer release ignored");
      return;
    }
    this.#emit("lease.released", "viewer released");
    this.#onHolderRemoved();
    this.#armExpiry();
  }

  /** Drop every viewer hold belonging to a session, e.g. on logout. */
  releaseViewersForSession(sessionId: string): number {
    const dropped = this.#viewers.releaseSession(sessionId, this.#clock.now());
    if (dropped > 0) {
      this.#emit("lease.released", `${dropped} viewer lease(s) released for session`);
      this.#onHolderRemoved();
      this.#armExpiry();
    }
    return dropped;
  }

  /**
   * Add an explicit hold for work the control plane cannot observe (a terminal
   * driving CDP, a background script). Pass no `ttlMs` for a pin that lasts until
   * it is explicitly released.
   */
  pin(note: string, ttlMs?: number): PinLease {
    this.#assertUsable();
    const created = this.#pins.add(this.#nextId(), note, this.#clock.now(), ttlMs);
    this.#onHolderAdded();
    this.#armExpiry();
    this.#emit("pin.added", "browser pin added");
    return created;
  }

  unpin(id: string): void {
    if (!this.#pins.delete(id)) return;
    this.#emit("pin.removed", "browser pin removed");
    this.#onHolderRemoved();
    this.#armExpiry();
  }

  /**
   * Add a hold that is *identified* by its note instead of by a caller-held id.
   *
   * A browser tab or a page reload destroys whatever React state remembered the
   * pin id, which used to leave a permanent pin the UI could no longer release.
   * Reusing the existing pin with the same note makes the call idempotent, so a
   * reloaded or second window can re-derive the same pin from the status payload
   * and release exactly that one.
   */
  pinIdentified(note: string, ttlMs?: number): PinLease {
    this.#assertUsable();
    const now = this.#clock.now();
    const existing = this.#pins.findLive(note, now);
    if (existing) {
      if (ttlMs && ttlMs > 0) existing.expiresAt = now + ttlMs;
      this.#armExpiry();
      return existing;
    }
    return this.pin(note, ttlMs);
  }

  /** Release the pins with exactly this note. Never touches a differently-noted pin. */
  unpinNote(note: string): number {
    const removed = this.#pins.deleteNote(note);
    if (removed > 0) {
      this.#emit("pin.removed", "browser pin removed");
      this.#onHolderRemoved();
      this.#armExpiry();
    }
    return removed;
  }

  /** Currently held pins, expired ones excluded. */
  pins(): PinLease[] {
    return this.#pins.live(this.#clock.now());
  }

  // ------------------------------------------------------------- awake path

  /**
   * Resolve once the browser is usable. Returns immediately while it is already
   * awake; otherwise runs (or joins) a single wake. If a stop is in flight the
   * caller waits for that stop to finish and then waits for the wake, so a lease
   * taken during a stop is never allowed to use a browser that is going away.
   */
  async ready(): Promise<void> {
    this.#assertUsable();
    // A stop in flight owns the browser until it settles: the caller waits for
    // that stop and then for the restore, so it never receives a browser that is
    // being torn down (and never races a half-finished stop).
    const sleepInFlight = this.#s.sleepPromise;
    if (sleepInFlight) await sleepInFlight.catch(() => undefined);
    await this.#waitExclusive();
    // Read-only reconcile barrier. A freshly constructed lifecycle starts out
    // trusting its own optimistic state, but the container may already hold a
    // sleeping browser - or a browser a previous control plane still owes a
    // restore for. Until one probe confirms the real ownership, no caller is
    // handed a browser. An inconclusive probe fails closed instead of passing.
    await this.#reconcile();
    if (this.#s.asleep || this.#s.pendingRestore) {
      await this.#ensureAwake();
      return;
    }
    // The reconcile above is the only thing allowed to restore a usable state:
    // an unconfirmed browser never becomes usable here.
    if (this.#s.state === "error" && this.#s.browserRunning === true && !this.#s.pendingRestore) {
      this.#resumeUsable();
    }
  }

  /**
   * Explicit wake (single-flight). A no-op when the browser is already awake, but
   * never races a stop: if one is in flight the caller waits for it and then
   * restores, so a wake can never hand out a browser that is being torn down.
   */
  async wake(): Promise<void> {
    this.#assertUsable();
    const sleepInFlight = this.#s.sleepPromise;
    if (sleepInFlight) await sleepInFlight.catch(() => undefined);
    await this.#waitExclusive();
    await this.#reconcile();
    if (!this.#s.asleep && !this.#s.pendingRestore) {
      if (this.#s.state === "error" && this.#s.browserRunning === true && !this.#s.pendingRestore) {
        this.#resumeUsable();
      }
      return;
    }
    await this.#ensureAwake();
  }

  // ------------------------------------------------------------- sleep path

  /**
   * Run one sleep cycle now instead of waiting for the idle countdown. There is
   * deliberately no `force` option: a live task, viewer or pin always wins, and a
   * lease that arrives mid-snapshot still cancels the stop. Releasing a browser
   * underneath a running task is never a supported operation.
   */
  async sleepNow(): Promise<SleepOutcome> {
    this.#assertUsable();
    if (!this.#enabled) {
      const { message } = this.#fail("disabled");
      return { verdict: "blocked", message, warnings: [], savedAt: this.#s.snapshotAt };
    }
    this.#cancelIdle();
    if (this.#hasHolders()) {
      const { message } = this.#fail("holders");
      this.#emit("sleep.blocked", message);
      this.#scheduleIdle();
      return { verdict: "blocked", message, warnings: [], savedAt: this.#s.snapshotAt };
    }
    return this.#runSleepCycle();
  }

  /**
   * The sandbox container was stopped (or found stopped at start). Nothing in it
   * can be probed or released, so every timer goes off - otherwise the countdown
   * would exec into a stopped container every minute, and a leftover retry would
   * snapshot the fresh browser of the next start over the one holding the tabs.
   * What was proven about the browser no longer holds.
   */
  containerStopped(): void {
    if (this.#s.disposed || !this.#enabled) return;
    this.#s.suspended = true;
    this.#s.unproven = true;
    this.#containerGen += 1;
    this.#cancelIdle();
    this.#cancelRetry();
    this.#cancelExpiry();
    this.#s.reconciled = null;
    this.#s.browserRunning = null;
  }

  /**
   * The container is up again. Reconcile with what it really holds (a restore
   * the new browser still owes, or no browser yet) before the countdown re-arms;
   * a sleep cycle re-runs the reconcile first while it has not succeeded.
   */
  containerStarted(): void {
    if (this.#s.disposed || !this.#enabled || !this.#s.suspended) return;
    this.#s.suspended = false;
    const gen = this.#containerGen;
    const rearm = () => {
      if (this.#s.disposed || this.#s.suspended || gen !== this.#containerGen) return;
      this.#armExpiry();
      this.#onHolderRemoved();
    };
    this.#reconcile().then(rearm, (err) => {
      this.#log.warn?.("browser reconcile after container start failed", { detail: sanitizeDetail(err) });
      rearm();
    });
  }

  /**
   * Run `fn` while no wake/restore or sleep cycle runs: it waits for one in
   * flight, and one requested meanwhile waits for `fn`. For work that disturbs
   * the browser's own clients (restarting the image's CDP clients). `fn` must not
   * call `ready()`/`wake()`, which would wait for itself.
   */
  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    this.#assertUsable();
    for (;;) {
      const busy = this.#s.sleepPromise ?? this.#s.wakePromise ?? this.#exclusive;
      if (!busy) break;
      await busy.catch(() => undefined);
    }
    let done!: () => void;
    this.#exclusive = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      return await fn();
    } finally {
      this.#exclusive = null;
      done();
    }
  }

  async #waitExclusive(): Promise<void> {
    while (this.#exclusive) await this.#exclusive;
  }

  /** Stop the idle countdown and refuse further operations. Never stops a browser. */
  shutdown(): void {
    if (this.#s.disposed) return;
    this.#s.disposed = true;
    this.#cancelIdle();
    this.#cancelRetry();
    this.#cancelExpiry();
    this.#emit("shutdown", "lifecycle disposed");
  }

  // ------------------------------------------------------------- internals

  /**
   * Errors from the container runtime can embed page URLs, cookies, tokens or
   * serialized storage. Nothing that reaches the API or the UI may carry those,
   * so the caller-visible text is a fixed catalog sentence chosen by a stable
   * code; the raw text is only ever reduced to a short redacted breadcrumb for
   * the server log, where it stays inside this process.
   */
  #fail(code: LifecycleErrorCode, raw?: unknown): { code: LifecycleErrorCode; message: string } {
    const message = errorMessage(code);
    this.#s.lastErrorReason = null;
    this.#s.lastErrorCode = code;
    if (raw !== undefined) {
      this.#log.warn?.("browser lifecycle failure", { code, detail: sanitizeDetail(raw) });
    }
    return { code, message };
  }

  #clearError(): void {
    this.#s.lastErrorReason = null;
    this.#s.lastErrorCode = null;
  }

  /** What went wrong last, worded when it is read: a status poll is answered in its reader's language. */
  #errorText(): string | null {
    if (this.#s.lastErrorCode === null) return null;
    return (
      (this.#s.lastErrorReason !== null ? blockMessage(this.#s.lastErrorReason) : undefined) ??
      errorMessage(this.#s.lastErrorCode)
    );
  }

  #assertUsable(): void {
    if (this.#s.disposed) throw new Error(t().browser.lifecycle.closed);
  }

  #leaseSummary(now: number): LeaseSummary {
    const { turns, calls, holds } = this.#leases.counts();
    return {
      turns,
      viewers: this.#viewers.live(now).length,
      calls,
      holds,
      pins: this.#pins.live(now).length,
    };
  }

  /** Drop expired viewers/pins so the holder count reflects reality. */
  #prune(): void {
    const now = this.#clock.now();
    const viewersExpired = this.#viewers.prune(now);
    for (let i = 0; i < viewersExpired; i++) this.#emit("viewer.expired", "viewer lease expired");
    const pinsExpired = this.#pins.prune(now);
    for (let i = 0; i < pinsExpired; i++) this.#emit("pin.removed", "browser pin expired");
  }

  #hasHolders(): boolean {
    this.#prune();
    return this.#leases.size > 0 || this.#viewers.size > 0 || this.#pins.size > 0;
  }

  #onHolderAdded(): void {
    this.#s.dirtySince = null;
    this.#cancelRetry();
    this.#cancelIdle();
    if (this.#s.state === "idle" || this.#s.state === "error") {
      // A holder appeared while the browser was only idling or after a failed
      // transition; the browser itself was never released in either case.
      this.#setState("awake");
    }
  }

  #onHolderRemoved(): void {
    if (this.#s.disposed || !this.#enabled) return;
    if (this.#hasHolders()) return;
    if (this.#s.asleep || this.#s.pendingRestore) return;
    this.#scheduleIdle();
  }

  #scheduleIdle(): void {
    if (this.#s.disposed || !this.#enabled || this.#s.suspended) return;
    // A countdown must not run for a browser that still owes a restore: stopping
    // it would discard the tabs the user is waiting for.
    if (this.#s.pendingRestore) return;
    this.#cancelIdle();
    // A resident browser is idle but never counts down to a release.
    if (!this.#releaseWhenIdle) {
      this.#setState("idle");
      return;
    }
    const delay = this.#idleMs;
    this.#idleDeadline = this.#clock.now() + delay;
    this.#setState("idle");
    this.#idleTimer.arm(() => {
      this.#idleDeadline = null;
      void this.#runSleepCycle().catch(() => undefined);
    }, delay);
    this.#emit("idle.scheduled", `browser released in ${Math.round(delay / 1000)} s`);
  }

  #cancelIdle(): void {
    this.#idleTimer.cancel();
    this.#idleDeadline = null;
  }

  #cancelExpiry(): void {
    this.#expiryTimer.cancel();
  }

  /**
   * Viewers and TTL pins expire on their own, but nothing would notice: without a
   * timer armed at the earliest expiry, a browser held only by an expired viewer
   * would never be released. Re-arms whenever holders change.
   */
  #armExpiry(): void {
    this.#cancelExpiry();
    if (this.#s.disposed || !this.#enabled || this.#s.suspended) return;
    // Expiry only matters for holders; a pending restore is handled by ready().
    if (this.#s.pendingRestore) return;
    const now = this.#clock.now();
    const viewersAt = this.#viewers.earliestExpiry();
    const pinsAt = this.#pins.earliestExpiry();
    const earliest = viewersAt === null ? pinsAt : pinsAt === null ? viewersAt : Math.min(viewersAt, pinsAt);
    if (earliest === null) return;
    // `#prune` treats `now >= expiry` as expired, so firing exactly at `earliest`
    // is enough; no +1 and no zero-delay spin.
    const delay = Math.max(0, earliest - now);
    this.#expiryTimer.arm(() => {
      if (this.#s.disposed) return;
      this.#onHolderRemoved();
      this.#armExpiry();
    }, delay);
  }

  #scheduleRetry(): void {
    if (this.#s.disposed || !this.#enabled || this.#s.suspended || this.#retryTimer.armed) return;
    this.#retryTimer.arm(() => {
      if (this.#s.disposed || !this.#enabled || this.#s.suspended) return;
      if (this.#s.asleep || this.#hasHolders() || this.#s.pendingRestore) return;
      void this.#runSleepCycle().catch(() => undefined);
    }, this.#retryDelayMs);
  }

  #cancelRetry(): void {
    this.#retryTimer.cancel();
  }

  async #ensureAwake(): Promise<void> {
    if (!this.#s.asleep && !this.#s.pendingRestore) return;
    if (this.#s.wakePromise) return this.#s.wakePromise;
    const promise = runWake(this.#s, this.#ops).finally(() => {
      if (this.#s.wakePromise === promise) this.#s.wakePromise = null;
    });
    this.#s.wakePromise = promise;
    return promise;
  }

  #runSleepCycle(): Promise<SleepOutcome> {
    if (this.#s.sleepPromise) return this.#s.sleepPromise;
    const promise = sleepCycle(this.#s, this.#ops)
      .catch((err) => {
        const { message } = this.#fail("runtime_error", err);
        this.#setState("error");
        this.#log.error?.("browser sleep cycle failed", { error: message });
        this.#emit("sleep.failed", message);
        this.#scheduleRetry();
        return { verdict: "error" as SleepVerdict, message, warnings: this.#s.warnings, savedAt: this.#s.snapshotAt };
      })
      .finally(() => {
        if (this.#s.sleepPromise === promise) this.#s.sleepPromise = null;
      });
    this.#s.sleepPromise = promise;
    return promise;
  }

  /**
   * Return to a truthful usable state after a transition that left the browser
   * running. This is deliberately narrow: it is only called once a probe has
   * *confirmed* the browser is running and owned and owes no restore, so it can
   * never promote an unattributed or restore-owed browser to "usable".
   */
  #resumeUsable(): void {
    if (this.#s.pendingRestore) {
      this.#setState("awake");
      return;
    }
    if (this.#hasHolders()) this.#setState("awake");
    else this.#scheduleIdle();
  }

  #setState(next: BrowserLifecycleState): void {
    if (this.#s.state === next) return;
    this.#s.state = next;
    this.#since = this.#clock.now();
  }

  #emit(type: LifecycleEventType, message?: string, reason?: WakeFailureReason): void {
    this.#onEvent?.({ type, state: this.#s.state, message, ...(reason ? { reason } : {}) });
  }
}
