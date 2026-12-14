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
import { systemClock, wakeFailureReason } from "./events.js";
import type {
  LifecycleClock,
  LifecycleEventType,
  LifecycleLogger,
  LifecycleEvent,
  WakeFailureReason,
} from "./events.js";
import { LeaseTable } from "./leases.js";
import { blockMessage, errorMessage, sanitizeDetail, WakeRefused } from "./messages.js";
import { DEFAULTS } from "./options.js";
import type { BrowserLifecycleOptions, Lease, LeaseKind, SleepOutcome, SleepVerdict } from "./options.js";
import { PinTable } from "./pins.js";
import { matchesKnownIdentity, snapshotRefusalCode, stopRefusalCode, stopSourceOf } from "./probes.js";
import type { StopSource } from "./probes.js";
import type { BrowserRuntimeLike, RuntimeStatus } from "./runtime.js";
import { OneShotTimer } from "./timer.js";
import { ViewerTable } from "./viewers.js";

/**
 * Restores of one snapshot after which the runtime gives up a tab that keeps
 * failing (browser-runtime.py RESTORE_TAB_MAX_ATTEMPTS), so the browser comes back
 * without it. A wake spends them at once: spread over separate wakes, every try
 * would fail the task that needed the browser (a daily task, for days). A restore that ran out of
 * time is resumed the same way: its progress is kept, and a cold start on a slow sandbox host (the
 * container, Chromium, then every tab) can take longer than one budget.
 */
const WAKE_TAB_TRIES = 3;

/**
 * Owns the awake/idle/snapshotting/asleep/restoring/error state for one sandbox
 * browser. All methods are safe to call concurrently; sleep and wake are
 * single-flight, and `ready()` is the only call that can bring the browser back.
 */
export class BrowserLifecycle {
  #runtime: BrowserRuntimeLike;
  #clock: LifecycleClock;
  #log: LifecycleLogger;
  #onEvent: ((event: LifecycleEvent) => void) | undefined;
  #enabled: boolean;
  #idleMs: number;
  #releaseWhenIdle: boolean;
  #viewerTtlMs: number;
  #retryDelayMs: number;
  #dirtyInputGraceMs: number;
  #snapshotTimeoutMs: number;
  #stopTimeoutMs: number;
  #wakeTimeoutMs: number;
  #reconcileTimeoutMs: number;
  #reconcileRetryMs: number;

  #state: BrowserLifecycleState;
  #epoch = 0;
  #since: number;
  /** The snapshot refusal that names the real problem behind `#lastErrorCode`, if any. */
  #lastErrorReason: string | null = null;
  #lastErrorCode: LifecycleErrorCode | null = null;

  /** Physical truth: true only after a stop confirmed the browser is gone. */
  #asleep = false;

  #leases = new LeaseTable();
  #viewers: ViewerTable;
  #pins = new PinTable();

  #idleTimer: OneShotTimer;
  #idleDeadline: number | null = null;
  #retryTimer: OneShotTimer;
  /** Re-evaluates holders when the earliest viewer/pin lease expires. */
  #expiryTimer: OneShotTimer;

  #sleepPromise: Promise<SleepOutcome> | null = null;
  #wakePromise: Promise<void> | null = null;
  /**
   * One-shot read-only reconcile that every real browser use awaits first. It
   * exists because a freshly constructed lifecycle starts out trusting its own
   * optimistic `awake`/`idle` state, while the container may actually hold a
   * *sleeping* browser or a browser a previous control plane still owes a restore
   * for. Without it the first `ready()` after a restart would hand out a browser
   * that has to be rebuilt. Coalesced: concurrent callers share one probe.
   */
  #reconciled: Promise<void> | null = null;

  #snapshotAt: number | null = null;
  #snapshotSchema: number | null = null;
  #snapshotHasStorage = false;
  #storageCounts: NonNullable<RuntimeStatus["storageCounts"]> | null = null;
  #transitionBusy = false;
  #warnings: SnapshotWarning[] = [];
  /** Set when `#warnings` is the one refusal the lifecycle itself describes, so it is told in the reader's language. */
  #warningReason: string | null = null;
  #unrestoredTabCount: number | null = null;
  /** First release blocked by unsubmitted input since the browser was last held. */
  #dirtySince: number | null = null;

  #browserRunning: boolean | null = null;
  #probedAt: number | null = null;
  /**
   * Set when the container reports a running browser whose snapshot has not been
   * rebuilt into it yet (the usual state right after a control-plane restart).
   * The browser is not handed to a caller until the restore ran, and the idle
   * path refuses to snapshot-and-stop it so the pre-sleep tabs cannot be lost.
   */
  #pendingRestore = false;
  /** savedAt of the snapshot the running browser was built from. */
  #restoredSnapshotAt: number | null = null;
  /** Browser process identity the pending restore belongs to (from the snapshot). */
  #pendingRestorePid: number | null = null;
  #pendingRestoreStarttime: number | null = null;
  /**
   * Identity of the browser a stop is being attempted against, captured from a
   * fresh read-only probe immediately before the stop. A post-failure probe is
   * only allowed to declare the browser "still usable" when it reports this exact
   * process, so a recycled PID or a replacement browser is never adopted.
   */
  #stopSourcePid: number | null = null;
  #stopSourceStarttime: number | null = null;

  /**
   * True while the sandbox container itself is stopped (the whole-container idle
   * stop). Nothing in it can be probed, snapshotted or stopped, so every timer is
   * off until `containerStarted()`.
   */
  #suspended = false;
  /** Set by a container stop: no sleep cycle may run before a reconcile succeeds again. */
  #unproven = false;
  /** Bumped on every container stop, so a reconcile from before it cannot vouch for after. */
  #containerGen = 0;
  /** True while a sleep cycle waits on the reconcile it requires first. */
  #sleepGating = false;
  /** Held by `runExclusive`; wake/restore and sleep cycles wait for it. */
  #exclusive: Promise<void> | null = null;

  #disposed = false;
  #nextId: () => string;
  #seq = 0;

  constructor(opts: BrowserLifecycleOptions) {
    this.#runtime = opts.runtime;
    this.#clock = opts.clock ?? systemClock;
    this.#log = opts.log ?? {};
    this.#onEvent = opts.onEvent;
    this.#enabled = opts.enabled ?? DEFAULTS.enabled;
    this.#idleMs = Math.max(0, opts.idleMs ?? DEFAULTS.idleMs);
    this.#releaseWhenIdle = opts.releaseWhenIdle ?? DEFAULTS.releaseWhenIdle;
    this.#viewerTtlMs = Math.max(0, opts.viewerTtlMs ?? DEFAULTS.viewerTtlMs);
    this.#retryDelayMs = Math.max(0, opts.retryDelayMs ?? DEFAULTS.retryDelayMs);
    this.#dirtyInputGraceMs = Math.max(0, opts.dirtyInputGraceMs ?? DEFAULTS.dirtyInputGraceMs);
    this.#snapshotTimeoutMs = opts.snapshotTimeoutMs ?? DEFAULTS.snapshotTimeoutMs;
    this.#stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULTS.stopTimeoutMs;
    this.#wakeTimeoutMs = opts.wakeTimeoutMs ?? DEFAULTS.wakeTimeoutMs;
    this.#reconcileTimeoutMs = Math.max(0, opts.reconcileTimeoutMs ?? DEFAULTS.reconcileTimeoutMs);
    this.#reconcileRetryMs = Math.max(1, opts.reconcileRetryMs ?? DEFAULTS.reconcileRetryMs);
    this.#nextId = opts.newId ?? (() => `lease-${++this.#seq}`);
    this.#viewers = new ViewerTable(this.#viewerTtlMs);
    this.#idleTimer = new OneShotTimer(this.#clock);
    this.#retryTimer = new OneShotTimer(this.#clock);
    this.#expiryTimer = new OneShotTimer(this.#clock);
    // An idle browser with nothing holding it: arm the countdown immediately so a
    // freshly started control plane releases a browser nobody is using.
    this.#state = this.#enabled ? "idle" : "awake";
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
      state: this.#state,
      idleDeadline: this.#idleDeadline,
      since: this.#since,
      epoch: this.#epoch,
      leases: this.#leaseSummary(now),
      pins: this.#pins.live(now),
      lastError: this.#errorText(),
      lastErrorCode: this.#lastErrorCode,
      snapshotAt: this.#snapshotAt,
      restoredSnapshotAt: this.#restoredSnapshotAt,
      restorePending: this.#pendingRestore,
      lastSnapshotWarnings: this.#warningReason
        ? [
            {
              code: this.#warningReason as SnapshotWarning["code"],
              message: blockMessage(this.#warningReason) ?? errorMessage("snapshot_blocked"),
              tabIndex: null,
            },
          ]
        : this.#warnings,
      unrestoredTabCount: this.#unrestoredTabCount,
      browserRunning: this.#browserRunning,
      probedAt: this.#probedAt,
      snapshotSchema: this.#snapshotSchema,
      snapshotHasStorage: this.#snapshotHasStorage,
      storageCounts: this.#storageCounts,
      transitionBusy: this.#transitionBusy,
    };
  }

  /**
   * Refresh the physical view of the browser without waking it, and reconcile the
   * displayed state when it disagrees with reality (the usual case after a control
   * plane restart, or after an out-of-band stop). Read-only by construction.
   */
  async observeRuntime(): Promise<BrowserLifecycleStatus> {
    // Capture the epoch before awaiting: if a sleep/wake completes while the probe
    // is in flight, its result describes an older physical world and must be
    // discarded rather than allowed to overwrite the newer state.
    const epochAtStart = this.#epoch;
    let res: RuntimeStatus;
    try {
      res = await this.#runtime.status({ timeoutMs: this.#stopTimeoutMs });
    } catch (err) {
      this.#log.warn?.("browser status probe failed", { detail: sanitizeDetail(err) });
      if (this.#epoch !== epochAtStart) {
        // A transition landed while we were probing; its verdict is newer than
        // this failed probe, so do not let the failure blank it out.
        this.#log.debug?.("discarding stale browser status probe");
        return this.status();
      }
      this.#probedAt = this.#clock.now();
      this.#browserRunning = null;
      this.#reconciled = null;
      return this.status();
    }
    if (this.#epoch !== epochAtStart) {
      // A transition landed while we were probing; keep its verdict.
      this.#log.debug?.("discarding stale browser status probe");
      return this.status();
    }
    this.#probedAt = this.#clock.now();
    this.#browserRunning = res.ok ? res.browserRunning : null;
    if (!res.ok) {
      this.#reconciled = null;
      return this.status();
    }
    // Never reconcile underneath an in-flight transition: the cycle itself owns
    // the state until it settles.
    if (this.#sleepPromise || this.#wakePromise || this.#disposed) return this.status();

    // The runtime is the only authority on whether a restore is owed: a snapshot
    // existing on disk does not mean this browser was ever released, so it must
    // never be converted into a pending restore here.
    const pending = res.restorePending === true;
    this.#transitionBusy = res.transitionBusy === true;
    if (this.#transitionBusy) this.#reconciled = null;
    if (typeof res.snapshotAt === "number") this.#snapshotAt = res.snapshotAt;
    this.#snapshotSchema = typeof res.snapshotSchema === "number" ? res.snapshotSchema : null;
    this.#snapshotHasStorage = res.snapshotHasStorage === true;
    this.#storageCounts = res.storageCounts ?? null;
    if (res.browserRunning && pending) {
      if (!this.#pendingRestore) {
        this.#pendingRestore = true;
        this.#epoch += 1;
        this.#cancelIdle();
        this.#cancelRetry();
        this.#setState("awake");
        this.#fail("restore_pending");
        this.#emit("reconciled", "browser running, snapshot not restored yet; it is restored before next use");
      } else {
        // Still owed: keep the countdown off and remember the identity it belongs to.
        this.#cancelIdle();
      }
      this.#asleep = false;
      this.#rememberPendingIdentity(res);
      return this.status();
    }
    if (res.browserRunning === null || res.browserAttribution === "unknown") {
      // Ownership unknown: leave the physical flags exactly as they are. Adopting
      // `asleep` here would let the next ready() start a second Chromium, and
      // adopting "usable" would hand out a browser we cannot account for.
      this.#browserRunning = null;
      this.#reconciled = null;
      // A pending restore we could not rule out stays owed: the next ready() must
      // still reconcile and restore rather than treat the browser as usable.
      if (this.#asleep) this.#pendingRestore = true;
      return this.status();
    }
    if (!res.browserRunning && !this.#asleep) {
      // The browser is really gone while we believed it was awake: adopt reality
      // instead of claiming it is usable.
      this.#asleep = true;
      this.#pendingRestore = false;
      this.#forgetPendingIdentity();
      this.#epoch += 1;
      this.#cancelIdle();
      this.#setState("asleep");
      this.#emit("reconciled", "browser found stopped; now asleep");
    } else if (res.browserRunning && this.#asleep) {
      // The runtime is the only authority on whether a restore is owed. A
      // snapshot file merely existing - e.g. a capture that was followed by a
      // lease cancelling the stop - must never be turned into a pending restore
      // here, or the next caller would rebuild over live pages.
      if (pending) {
        // Chromium is up and the runtime confirms it still owes the restore of the
        // snapshot we released it for: the next caller must restore before use.
        this.#pendingRestore = true;
        this.#epoch += 1;
        this.#cancelRetry();
        this.#cancelIdle();
        this.#fail("restore_pending");
        this.#emit("reconciled", "browser running, snapshot not restored yet; it is restored before next use");
        this.#rememberPendingIdentity(res);
      } else {
        // A browser that came back without being released for a snapshot we still
        // hold is simply running: it is a normal, usable browser, not a lost one.
        this.#epoch += 1;
        this.#cancelRetry();
        this.#clearError();
        this.#resumeUsable();
        this.#emit("reconciled", "browser found running; now usable");
      }
      this.#asleep = false;
    } else if (this.#pendingRestore && res.browserRunning === true) {
      // A pending restore that the runtime no longer reports is done: the tabs are
      // back and the browser is usable again. Only a running browser can prove
      // that; after a failed wake nothing runs and the restore is still owed.
      this.#pendingRestore = false;
      this.#forgetPendingIdentity();
      this.#restoredSnapshotAt = res.restoredSnapshotAt ?? this.#snapshotAt;
      this.#clearError();
      this.#resumeUsable();
      this.#emit("reconciled", "snapshot restored into the running browser");
    } else if (
      res.browserRunning === true &&
      !this.#asleep &&
      !this.#pendingRestore &&
      (this.#lastErrorCode === "runtime_error" || this.#lastErrorCode === "reconcile_failed")
    ) {
      // The runtime could not be reached or errored earlier, but this probe proves
      // the same browser runs, owned, with nothing owed: the error is stale. Other
      // codes explain why a release was refused and stay until the next cycle.
      this.#cancelRetry();
      this.#clearError();
      if (this.#state === "error") this.#resumeUsable();
    }
    if (typeof res.snapshotAt === "number" && this.#snapshotAt === null) this.#snapshotAt = res.snapshotAt;
    return this.status();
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
    if (this.#reconciled) return this.#reconciled;
    const gen = this.#containerGen;
    const promise = this.#runReconcile().then(
      () => {
        // Proven again, unless the container stopped while the probe was out.
        if (gen === this.#containerGen) this.#unproven = false;
      },
      (err) => {
        // A failed barrier must not be cached as done: drop the memo so the next
        // ready() tries again, and keep a stable, secret-free code surfaced.
        if (this.#reconciled === promise) this.#reconciled = null;
        throw err;
      },
    );
    this.#reconciled = promise;
    return promise;
  }

  async #runReconcile(): Promise<void> {
    const deadline = this.#clock.now() + this.#reconcileTimeoutMs;
    for (;;) {
      // Never probe underneath an in-flight transition this process owns: the
      // cycle re-checks ownership itself and will settle the state. A sleep cycle
      // that is itself waiting on this reconcile is not waited for.
      const inFlight = (this.#sleepGating ? null : this.#sleepPromise) ?? this.#wakePromise;
      if (inFlight) {
        await inFlight.catch(() => undefined);
        continue;
      }
      const epochAtStart = this.#epoch;
      let res: RuntimeStatus;
      try {
        res = await this.#runtime.status({ timeoutMs: this.#stopTimeoutMs });
      } catch (err) {
        this.#log.warn?.("browser reconcile probe failed", { detail: sanitizeDetail(err) });
        throw this.#reconcileError("reconcile_failed", err);
      }
      if (this.#epoch !== epochAtStart) {
        // A transition landed while we were probing; re-probe against the newer
        // physical world instead of trusting a stale answer.
        continue;
      }
      this.#probedAt = this.#clock.now();
      if (!res.ok) {
        this.#browserRunning = null;
        throw this.#reconcileError("reconcile_failed", res.message);
      }
      this.#adoptRuntimeStatus(res);
      // Another process is still stopping/restoring. Wait for it to clear, but
      // only within the bounded budget - a lock we cannot outlast fails closed.
      if (res.transitionBusy === true) {
        if (this.#clock.now() >= deadline) {
          throw this.#reconcileError(
            "reconcile_failed",
            "another process is still stopping/restoring the browser; timed out waiting",
          );
        }
        await this.#sleep(this.#reconcileRetryMs);
        continue;
      }
      // Ownership must be confirmed. `null`/`unknown` is never "absent": passing
      // it would let the next caller start a second Chromium.
      if (res.browserRunning === null || res.browserAttribution === "unknown") {
        this.#browserRunning = null;
        throw this.#reconcileError("reconcile_failed", "browser ownership could not be confirmed");
      }
      // A successful probe means the transient reconcile failure is over: clear it
      // so the status stops reporting a stale error.
      if (this.#lastErrorCode === "reconcile_failed") this.#clearError();
      if (res.browserRunning === false) {
        // Proven gone. The next step (ensureAwake) rebuilds it from the snapshot.
        this.#asleep = true;
        this.#pendingRestore = false;
        this.#forgetPendingIdentity();
        return;
      }
      // Running and owned. A restore the runtime still owes makes the browser
      // unusable until ready() runs (or joins) it.
      if (res.restorePending === true) {
        this.#pendingRestore = true;
        this.#asleep = false;
        this.#rememberPendingIdentity(res);
        return;
      }
      // The barrier may only *raise* the asleep/pending flags, never lower them:
      //  - a locally-recorded `asleep` reflects a release this incarnation really
      //    performed, and a runtime that still claims a running browser is either
      //    stale or looking at a process we never accounted for - the next step
      //    (a real wake/restore) settles it;
      //  - a locally-recorded `pendingRestore` reflects work this incarnation owes;
      //    a probe cannot prove the tabs were rebuilt, so only a completed restore
      //    (`#ensureAwake`) may clear it.
      // Adopting the browser here would hand out a process we refused to trust.
      if (this.#asleep || this.#pendingRestore) return;
      // A failed sleep left the same browser running: the browser is genuinely
      // usable, so leave a failed-transition state and re-arm the countdown.
      if (this.#state === "error" || this.#state === "idle") {
        if (this.#state === "error") this.#clearError();
        this.#resumeUsable();
      }
      return;
    }
  }

  /**
   * Adopt the read-only facts a probe returned. It never *derives* a pending
   * restore from a snapshot file: the runtime is the only authority on whether a
   * restore is still owed, so a snapshot merely existing never triggers a rebuild.
   */
  #adoptRuntimeStatus(res: RuntimeStatus): void {
    this.#browserRunning = res.browserRunning;
    this.#transitionBusy = res.transitionBusy === true;
    if (typeof res.snapshotAt === "number") this.#snapshotAt = res.snapshotAt;
    this.#snapshotSchema = typeof res.snapshotSchema === "number" ? res.snapshotSchema : null;
    this.#snapshotHasStorage = res.snapshotHasStorage === true;
    this.#storageCounts = res.storageCounts ?? null;
    if (typeof res.restoredSnapshotAt === "number") this.#restoredSnapshotAt = res.restoredSnapshotAt;
  }

  #reconcileError(code: LifecycleErrorCode, raw?: unknown): Error {
    const { message } = this.#fail(code, raw);
    this.#lastErrorCode = code;
    return new Error(message);
  }

  /** Clock-based sleep so a fake clock keeps tests deterministic. */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.#clock.setTimeout(resolve, ms);
    });
  }

  /** Remember which browser process the owed restore belongs to. */
  #rememberPendingIdentity(res: RuntimeStatus): void {
    if (typeof res.pendingBrowserPid === "number") this.#pendingRestorePid = res.pendingBrowserPid;
    if (typeof res.pendingBrowserStarttime === "number") {
      this.#pendingRestoreStarttime = res.pendingBrowserStarttime;
    }
  }

  #forgetPendingIdentity(): void {
    this.#pendingRestorePid = null;
    this.#pendingRestoreStarttime = null;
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
    const sleepInFlight = this.#sleepPromise;
    if (sleepInFlight) await sleepInFlight.catch(() => undefined);
    await this.#waitExclusive();
    // Read-only reconcile barrier. A freshly constructed lifecycle starts out
    // trusting its own optimistic state, but the container may already hold a
    // sleeping browser - or a browser a previous control plane still owes a
    // restore for. Until one probe confirms the real ownership, no caller is
    // handed a browser. An inconclusive probe fails closed instead of passing.
    await this.#reconcile();
    if (this.#asleep || this.#pendingRestore) {
      await this.#ensureAwake();
      return;
    }
    // The reconcile above is the only thing allowed to restore a usable state:
    // an unconfirmed browser never becomes usable here.
    if (this.#state === "error" && this.#browserRunning === true && !this.#pendingRestore) {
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
    const sleepInFlight = this.#sleepPromise;
    if (sleepInFlight) await sleepInFlight.catch(() => undefined);
    await this.#waitExclusive();
    await this.#reconcile();
    if (!this.#asleep && !this.#pendingRestore) {
      if (this.#state === "error" && this.#browserRunning === true && !this.#pendingRestore) {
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
      return { verdict: "blocked", message, warnings: [], savedAt: this.#snapshotAt };
    }
    this.#cancelIdle();
    if (this.#hasHolders()) {
      const { message } = this.#fail("holders");
      this.#emit("sleep.blocked", message);
      this.#scheduleIdle();
      return { verdict: "blocked", message, warnings: [], savedAt: this.#snapshotAt };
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
    if (this.#disposed || !this.#enabled) return;
    this.#suspended = true;
    this.#unproven = true;
    this.#containerGen += 1;
    this.#cancelIdle();
    this.#cancelRetry();
    this.#cancelExpiry();
    this.#reconciled = null;
    this.#browserRunning = null;
  }

  /**
   * The container is up again. Reconcile with what it really holds (a restore
   * the new browser still owes, or no browser yet) before the countdown re-arms;
   * a sleep cycle re-runs the reconcile first while it has not succeeded.
   */
  containerStarted(): void {
    if (this.#disposed || !this.#enabled || !this.#suspended) return;
    this.#suspended = false;
    const gen = this.#containerGen;
    const rearm = () => {
      if (this.#disposed || this.#suspended || gen !== this.#containerGen) return;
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
      const busy = this.#sleepPromise ?? this.#wakePromise ?? this.#exclusive;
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
    if (this.#disposed) return;
    this.#disposed = true;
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
    this.#lastErrorReason = null;
    this.#lastErrorCode = code;
    if (raw !== undefined) {
      this.#log.warn?.("browser lifecycle failure", { code, detail: sanitizeDetail(raw) });
    }
    return { code, message };
  }

  #clearError(): void {
    this.#lastErrorReason = null;
    this.#lastErrorCode = null;
  }

  /** What went wrong last, worded when it is read: a status poll is answered in its reader's language. */
  #errorText(): string | null {
    if (this.#lastErrorCode === null) return null;
    return (
      (this.#lastErrorReason !== null ? blockMessage(this.#lastErrorReason) : undefined) ??
      errorMessage(this.#lastErrorCode)
    );
  }

  /**
   * Read-only probe used after a failed stop. It returns the whole picture, not
   * just "something is running": a running process is only usable when the
   * runtime also says there is no owed restore and its identity matches what we
   * were dealing with. Anything else stays fail-closed.
   */
  async #probeAfterFailedStop(): Promise<{
    running: boolean | null;
    usable: boolean;
    identityMatches: boolean;
  }> {
    try {
      const res = await this.#runtime.status({ timeoutMs: this.#stopTimeoutMs });
      if (!res.ok) {
        this.#browserRunning = null;
        this.#probedAt = this.#clock.now();
        return { running: null, usable: false, identityMatches: false };
      }
      this.#probedAt = this.#clock.now();
      this.#browserRunning = res.browserRunning;
      if (typeof res.snapshotAt === "number" && this.#snapshotAt === null) this.#snapshotAt = res.snapshotAt;
      if (res.browserRunning !== true) {
        // `false` means it is gone; `null` means we cannot tell. Neither is usable,
        // and the caller keeps them distinct in the status it reports.
        return { running: res.browserRunning === false ? false : null, usable: false, identityMatches: false };
      }
      // Identity: the browser we were about to stop must still be the same one,
      // otherwise we are looking at a process we never accounted for.
      const identityMatches = matchesKnownIdentity(res, {
        asleep: this.#asleep,
        stopSourcePid: this.#stopSourcePid,
        stopSourceStarttime: this.#stopSourceStarttime,
        pendingRestorePid: this.#pendingRestorePid,
        pendingRestoreStarttime: this.#pendingRestoreStarttime,
      });
      const owed = res.restorePending === true;
      return { running: true, usable: identityMatches && !owed, identityMatches };
    } catch (err) {
      this.#log.warn?.("browser status probe failed", { detail: sanitizeDetail(err) });
      return { running: null, usable: false, identityMatches: false };
    }
  }

  /**
   * Read-only probe taken immediately before a stop; `stopSourceOf` names what it
   * proves. A probe that fails or does not answer proves nothing (`unknown`).
   */
  async #captureStopSource(): Promise<StopSource> {
    let res: RuntimeStatus;
    try {
      res = await this.#runtime.status({ timeoutMs: this.#stopTimeoutMs });
    } catch (err) {
      this.#log.warn?.("pre-stop browser probe failed", { detail: sanitizeDetail(err) });
      return { kind: "unknown" };
    }
    if (!res.ok) return { kind: "unknown" };
    this.#probedAt = this.#clock.now();
    this.#adoptRuntimeStatus(res);
    return stopSourceOf(res);
  }

  #assertUsable(): void {
    if (this.#disposed) throw new Error(t().browser.lifecycle.closed);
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
    this.#dirtySince = null;
    this.#cancelRetry();
    this.#cancelIdle();
    if (this.#state === "idle" || this.#state === "error") {
      // A holder appeared while the browser was only idling or after a failed
      // transition; the browser itself was never released in either case.
      this.#setState("awake");
    }
  }

  #onHolderRemoved(): void {
    if (this.#disposed || !this.#enabled) return;
    if (this.#hasHolders()) return;
    if (this.#asleep || this.#pendingRestore) return;
    this.#scheduleIdle();
  }

  #scheduleIdle(): void {
    if (this.#disposed || !this.#enabled || this.#suspended) return;
    // A countdown must not run for a browser that still owes a restore: stopping
    // it would discard the tabs the user is waiting for.
    if (this.#pendingRestore) return;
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
    if (this.#disposed || !this.#enabled || this.#suspended) return;
    // Expiry only matters for holders; a pending restore is handled by ready().
    if (this.#pendingRestore) return;
    const now = this.#clock.now();
    const viewersAt = this.#viewers.earliestExpiry();
    const pinsAt = this.#pins.earliestExpiry();
    const earliest = viewersAt === null ? pinsAt : pinsAt === null ? viewersAt : Math.min(viewersAt, pinsAt);
    if (earliest === null) return;
    // `#prune` treats `now >= expiry` as expired, so firing exactly at `earliest`
    // is enough; no +1 and no zero-delay spin.
    const delay = Math.max(0, earliest - now);
    this.#expiryTimer.arm(() => {
      if (this.#disposed) return;
      this.#onHolderRemoved();
      this.#armExpiry();
    }, delay);
  }

  #scheduleRetry(): void {
    if (this.#disposed || !this.#enabled || this.#suspended || this.#retryTimer.armed) return;
    this.#retryTimer.arm(() => {
      if (this.#disposed || !this.#enabled || this.#suspended) return;
      if (this.#asleep || this.#hasHolders() || this.#pendingRestore) return;
      void this.#runSleepCycle().catch(() => undefined);
    }, this.#retryDelayMs);
  }

  #cancelRetry(): void {
    this.#retryTimer.cancel();
  }

  async #ensureAwake(): Promise<void> {
    if (!this.#asleep && !this.#pendingRestore) return;
    if (this.#wakePromise) return this.#wakePromise;
    const promise = (async () => {
      await this.#waitExclusive();
      this.#cancelRetry();
      // `restoring into a running browser` is the post-restart reconciliation
      // case: Chromium is up but its tabs still have to be rebuilt.
      const intoRunning = !this.#asleep;
      this.#setState("restoring");
      this.#emit(
        "wake.started",
        intoRunning ? "restoring the snapshot into the running browser" : "starting and restoring the browser",
      );
      let failure: WakeFailureReason = "other";
      try {
        let res = await this.#runtime.wake({ timeoutMs: this.#wakeTimeoutMs });
        // Only tabs failed (a sign-in page that no longer takes its saved session, say), the browser
        // MCP was not answering yet once the tabs were back, or the budget ran out: try again now; the
        // runtime resumes the restore where it stopped and gives a failing tab up on its last try.
        const resumable = (r: typeof res) =>
          !r.ok && (r.reason === "deadline_exceeded" || r.reason === "mcp_unready" || (r.failedTabs ?? 0) > 0);
        for (let tries = 1; resumable(res) && tries < WAKE_TAB_TRIES; tries++) {
          this.#log.warn?.("browser restore unfinished; trying again", {
            reason: res.reason ?? "tabs",
            failedTabs: res.failedTabs,
            attempt: tries + 1,
          });
          res = await this.#runtime.wake({ timeoutMs: this.#wakeTimeoutMs });
        }
        if (!res.ok) {
          // Reject with the fixed, secret-free text: the caller (and its logs)
          // must never receive a container message that can embed a page URL.
          // (Only here: recorded before the check, every successful wake logged a failure.)
          failure = wakeFailureReason(res);
          throw new WakeRefused(this.#fail("wake_failed", res.message).message);
        }
        this.#asleep = false;
        this.#pendingRestore = false;
        this.#restoredSnapshotAt = this.#snapshotAt;
        // A completed wake proves the browser is up; recording it keeps the
        // status honest without another probe.
        this.#browserRunning = true;
        this.#probedAt = this.#clock.now();
        this.#forgetPendingIdentity();
        this.#epoch += 1;
        this.#clearError();
        this.#setState("awake");
        this.#emit("wake.done", "browser restored");
        if (this.#hasHolders()) this.#cancelIdle();
        else this.#scheduleIdle();
      } catch (err) {
        // Keep the snapshot and the asleep flag: the next ready() retries the
        // restore instead of pretending the browser is usable.
        const known = err instanceof WakeRefused;
        const { message } = known ? this.#fail("wake_failed") : this.#fail("wake_failed", err);
        this.#pendingRestore = true;
        this.#setState("error");
        this.#log.error?.("browser restore failed", { error: message, reason: failure });
        this.#emit("wake.failed", message, failure);
        // Always throw the fixed, secret-free sentence. A runtime that rejects
        // with a raw Error must never hand a page URL or token to the caller.
        throw new Error(message);
      }
    })().finally(() => {
      if (this.#wakePromise === promise) this.#wakePromise = null;
    });
    this.#wakePromise = promise;
    return promise;
  }

  #runSleepCycle(): Promise<SleepOutcome> {
    if (this.#sleepPromise) return this.#sleepPromise;
    const promise = this.#sleepCycle()
      .catch((err) => {
        const { message } = this.#fail("runtime_error", err);
        this.#setState("error");
        this.#log.error?.("browser sleep cycle failed", { error: message });
        this.#emit("sleep.failed", message);
        this.#scheduleRetry();
        return { verdict: "error" as SleepVerdict, message, warnings: this.#warnings, savedAt: this.#snapshotAt };
      })
      .finally(() => {
        if (this.#sleepPromise === promise) this.#sleepPromise = null;
      });
    this.#sleepPromise = promise;
    return promise;
  }

  async #sleepCycle(): Promise<SleepOutcome> {
    await this.#waitExclusive();
    if (this.#suspended) {
      // The container is stopped: there is nothing to snapshot or release.
      return { verdict: "cancelled", message: null, warnings: this.#warnings, savedAt: this.#snapshotAt };
    }
    if (this.#unproven) {
      // The container stopped since the last reconcile: the browser running now
      // may still owe the restore of the snapshot holding the user's tabs, and
      // snapshotting it would overwrite that snapshot. Reconcile first.
      this.#sleepGating = true;
      try {
        await this.#reconcile();
      } catch {
        const message = this.#errorText() ?? errorMessage("reconcile_failed");
        this.#emit("sleep.blocked", message);
        this.#scheduleRetry();
        return { verdict: "blocked", message, warnings: this.#warnings, savedAt: this.#snapshotAt };
      } finally {
        this.#sleepGating = false;
      }
    }
    if (this.#asleep) {
      return { verdict: "asleep", message: null, warnings: this.#warnings, savedAt: this.#snapshotAt };
    }
    if (this.#pendingRestore) {
      // Snapshotting now would overwrite the snapshot the user's tabs live in
      // with whatever this stale browser happens to show. Refuse, surface it and
      // retry later; the next ready() rebuilds the tabs first.
      const { message } = this.#fail("restore_pending");
      this.#emit("sleep.blocked", message);
      this.#scheduleRetry();
      return { verdict: "blocked", message, warnings: this.#warnings, savedAt: this.#snapshotAt };
    }
    this.#cancelIdle();
    this.#setState("snapshotting");
    this.#emit("sleep.started", "saving the browser snapshot");

    let snap = await this.#runtime.snapshot({ timeoutMs: this.#snapshotTimeoutMs });
    if (snap.blocked && snap.reason === "dirty_input") {
      // A page that looks typed-in must not pin the browser forever (a reader's
      // page box counts too): once nobody has held the browser for the grace
      // period, release it anyway.
      const now = this.#clock.now();
      this.#dirtySince ??= now;
      if (now - this.#dirtySince >= this.#dirtyInputGraceMs) {
        this.#log.info?.("releasing despite unsubmitted input", {
          blockedSeconds: Math.round((now - this.#dirtySince) / 1000),
        });
        snap = await this.#runtime.snapshot({ timeoutMs: this.#snapshotTimeoutMs, policy: "warn" });
      }
    }
    const code = snapshotRefusalCode(snap);
    if (code !== null) {
      // A snapshot we cannot trust must never be followed by a stop.
      const failure = this.#fail(code, snap.message);
      // Only allowlisted, static text reaches the UI; runtime messages may
      // contain URLs or storage. Do not retain warnings from an older snapshot.
      const reason = snap.blocked && snap.reason ? snap.reason : null;
      const detail = reason !== null ? blockMessage(reason) : undefined;
      const message = detail ?? failure.message;
      this.#lastErrorReason = detail ? reason : null;
      this.#warnings = detail ? [{ code: reason as SnapshotWarning["code"], message: detail, tabIndex: null }] : [];
      this.#warningReason = detail ? reason : null;
      this.#setState("error");
      this.#log.warn?.("browser snapshot failed; keeping the browser running", { error: message });
      this.#emit("sleep.failed", message);
      this.#scheduleRetry();
      this.#armExpiry();
      return { verdict: "error", message, warnings: this.#warnings, savedAt: this.#snapshotAt };
    }
    this.#snapshotAt = snap.savedAt ?? this.#clock.now();
    this.#warnings = snap.warnings ?? [];
    this.#warningReason = null;
    this.#unrestoredTabCount = snap.skipped ?? 0;
    this.#snapshotHasStorage = snap.storageCounts != null;
    this.#storageCounts = snap.storageCounts ?? null;
    this.#dirtySince = null;
    this.#clearError();
    if (snap.orphansDropped)
      this.#log.info?.("left pages nobody owns out of the snapshot", { dropped: snap.orphansDropped });

    // A shutdown mid-snapshot must not start a stop: the cycle no longer owns
    // the browser's fate and shutting the control plane down is not a reason to
    // release a browser the operator may still be using.
    if (this.#disposed) {
      this.#emit("sleep.cancelled", "lifecycle disposed; release cancelled");
      return {
        verdict: "cancelled",
        message: "lifecycle disposed; release cancelled",
        warnings: this.#warnings,
        savedAt: this.#snapshotAt,
      };
    }

    // Re-check holders *after* the snapshot: a lease that arrived while we were
    // snapshotting means the user is back, so the stop is cancelled. Nothing can
    // override this - there is no force path.
    if (this.#hasHolders() || !this.#enabled) {
      this.#clearError();
      this.#setState("awake");
      this.#emit("sleep.cancelled", "browser held again during the snapshot; release cancelled");
      return {
        verdict: "cancelled",
        message: "browser held again during the snapshot; release cancelled",
        warnings: this.#warnings,
        savedAt: this.#snapshotAt,
      };
    }

    // Prove *which* browser is about to be released before asking for the stop.
    // Without a fully attributed source the runtime could release a process the
    // user is still typing in, so an inconclusive probe refuses instead.
    const source = await this.#captureStopSource();
    // The probe can take as long as the stop timeout: a lease taken meanwhile
    // (a turn starting) must still cancel the stop, exactly as after the snapshot.
    if (this.#hasHolders() || !this.#enabled || this.#disposed) {
      this.#clearError();
      this.#setState("awake");
      this.#emit("sleep.cancelled", "browser held again while it was being checked; release cancelled");
      return {
        verdict: "cancelled",
        message: "browser held again while it was being checked; release cancelled",
        warnings: this.#warnings,
        savedAt: this.#snapshotAt,
      };
    }
    if (source.kind === "already-gone") {
      // The release already happened; nothing is left to signal. Record it and let
      // the next caller rebuild from the snapshot we just wrote.
      this.#asleep = true;
      this.#restoredSnapshotAt = null;
      this.#epoch += 1;
      this.#browserRunning = false;
      this.#clearError();
      this.#setState("asleep");
      this.#emit("sleep.done", "browser was already stopped; now asleep");
      return { verdict: "asleep", message: null, warnings: this.#warnings, savedAt: this.#snapshotAt };
    }
    if (source.kind !== "ready") {
      const { message } = this.#fail(stopRefusalCode(source.kind));
      this.#log.warn?.("browser stop blocked", { reason: source.kind });
      // Never keep a stale `snapshotting` label: the browser is still up and needs
      // to look usable-with-a-caveat, not mid-transition.
      if (source.kind === "restore-owed") {
        this.#pendingRestore = true;
        this.#cancelIdle();
        this.#setState("awake");
      } else {
        // A refusal leaves the browser running and usable; only an unattributable
        // browser is a real error. Everything retries on the idle countdown.
        this.#setState(source.kind === "unknown" ? "error" : "awake");
        this.#scheduleRetry();
        this.#armExpiry();
      }
      this.#emit("sleep.blocked", message);
      return {
        verdict: source.kind === "unknown" ? "error" : "blocked",
        message,
        warnings: this.#warnings,
        savedAt: this.#snapshotAt,
      };
    }
    this.#stopSourcePid = source.pid;
    this.#stopSourceStarttime = source.starttime;

    const stopped = await this.#runtime.stop({
      timeoutMs: this.#stopTimeoutMs,
      sourcePid: source.pid,
      sourceStarttime: source.starttime,
    });
    if (!stopped.ok && stopped.reason === "snapshot_storage_missing") {
      // The helper refuses to release on a snapshot it cannot vouch for. The
      // browser was never signalled, so this is a refusal, not a failure: report
      // it as blocked and leave the browser running.
      const { message } = this.#fail("snapshot_storage_missing", stopped.message);
      this.#setState("awake");
      this.#scheduleRetry();
      this.#armExpiry();
      this.#emit("sleep.blocked", message);
      return { verdict: "blocked", message, warnings: this.#warnings, savedAt: this.#snapshotAt };
    }
    if (!stopped.ok) {
      // A failed stop does NOT prove the browser is still running: it may have
      // exited half-way. Re-probe before claiming anything, and when the probe is
      // inconclusive stay fail-closed (asleep) so callers wake instead of writing
      // into a browser that may be gone.
      const { message } = this.#fail("stop_failed", stopped.message);
      const probe = await this.#probeAfterFailedStop();
      if (probe.usable) {
        // The probe says the browser is the exact process we were dealing with
        // and the runtime owes no restore: it never went away, so the next caller
        // may use it. The failure stays visible but the browser is not "asleep".
        this.#browserRunning = true;
        this.#setState("error");
        this.#log.warn?.("browser stop failed; the same browser is still running", { error: message });
        this.#emit("sleep.failed", message);
        this.#scheduleRetry();
        this.#armExpiry();
        return { verdict: "error", message, warnings: this.#warnings, savedAt: this.#snapshotAt };
      }
      // Half-stopped, a process we cannot vouch for (different PID/starttime), or
      // unknown: stay fail-closed. `asleep` makes the next ready() run a restore
      // instead of handing out a browser whose state we cannot account for.
      this.#asleep = true;
      this.#browserRunning = probe.running;
      if (probe.running === true && !probe.identityMatches) {
        // Something is listening, but it is not the browser this lifecycle was
        // tracking. Do not adopt it as usable; require a restore first.
        this.#pendingRestore = true;
        this.#forgetPendingIdentity();
      }
      this.#epoch += 1;
      this.#setState("error");
      this.#log.warn?.("browser stop unconfirmed; will restore before next use", { error: message });
      this.#emit("sleep.failed", message);
      return { verdict: "error", message, warnings: this.#warnings, savedAt: this.#snapshotAt };
    }

    this.#asleep = true;
    this.#restoredSnapshotAt = null;
    this.#epoch += 1;
    this.#browserRunning = false;
    this.#stopSourcePid = null;
    this.#stopSourceStarttime = null;
    this.#setState("asleep");
    this.#emit("sleep.done", "browser released");
    return { verdict: "asleep", message: null, warnings: this.#warnings, savedAt: this.#snapshotAt };
  }

  /**
   * Return to a truthful usable state after a transition that left the browser
   * running. This is deliberately narrow: it is only called once a probe has
   * *confirmed* the browser is running and owned and owes no restore, so it can
   * never promote an unattributed or restore-owed browser to "usable".
   */
  #resumeUsable(): void {
    if (this.#pendingRestore) {
      this.#setState("awake");
      return;
    }
    if (this.#hasHolders()) this.#setState("awake");
    else this.#scheduleIdle();
  }

  #setState(next: BrowserLifecycleState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.#since = this.#clock.now();
  }

  #emit(type: LifecycleEventType, message?: string, reason?: WakeFailureReason): void {
    this.#onEvent?.({ type, state: this.#state, message, ...(reason ? { reason } : {}) });
  }
}
