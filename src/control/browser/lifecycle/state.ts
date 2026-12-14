/**
 * The state a `BrowserLifecycle` shares with the functions it delegates to
 * (`reconcile.ts`, `transitions.ts`): the runtime contract, the timeouts, and the
 * physical and displayed facts about the browser. The holder tables, timers and
 * idle countdown stay private to the class; the functions reach them only through
 * `LifecycleOps`, which the class implements with its own private methods.
 */

import type { BrowserLifecycleState, BrowserLifecycleStatus, LifecycleErrorCode, SnapshotWarning } from "../types.js";
import { systemClock } from "./events.js";
import type { LifecycleClock, LifecycleEventType, LifecycleLogger, WakeFailureReason } from "./events.js";
import { DEFAULTS } from "./options.js";
import type { BrowserLifecycleOptions, SleepOutcome } from "./options.js";
import type { BrowserRuntimeLike, RuntimeStatus } from "./runtime.js";

/** Mutable fields of one lifecycle, read and written by the class and its delegates alike. */
export class LifecycleFields {
  runtime: BrowserRuntimeLike;
  clock: LifecycleClock;
  log: LifecycleLogger;
  enabled: boolean;
  dirtyInputGraceMs: number;
  snapshotTimeoutMs: number;
  stopTimeoutMs: number;
  wakeTimeoutMs: number;
  reconcileTimeoutMs: number;
  reconcileRetryMs: number;

  state: BrowserLifecycleState;
  epoch = 0;
  /** The snapshot refusal that names the real problem behind `lastErrorCode`, if any. */
  lastErrorReason: string | null = null;
  lastErrorCode: LifecycleErrorCode | null = null;

  /** Physical truth: true only after a stop confirmed the browser is gone. */
  asleep = false;

  sleepPromise: Promise<SleepOutcome> | null = null;
  wakePromise: Promise<void> | null = null;
  /**
   * One-shot read-only reconcile that every real browser use awaits first. It
   * exists because a freshly constructed lifecycle starts out trusting its own
   * optimistic `awake`/`idle` state, while the container may actually hold a
   * *sleeping* browser or a browser a previous control plane still owes a restore
   * for. Without it the first `ready()` after a restart would hand out a browser
   * that has to be rebuilt. Coalesced: concurrent callers share one probe.
   */
  reconciled: Promise<void> | null = null;

  snapshotAt: number | null = null;
  snapshotSchema: number | null = null;
  snapshotHasStorage = false;
  storageCounts: NonNullable<RuntimeStatus["storageCounts"]> | null = null;
  transitionBusy = false;
  warnings: SnapshotWarning[] = [];
  /** Set when `warnings` is the one refusal the lifecycle itself describes, so it is told in the reader's language. */
  warningReason: string | null = null;
  unrestoredTabCount: number | null = null;
  /** First release blocked by unsubmitted input since the browser was last held. */
  dirtySince: number | null = null;

  browserRunning: boolean | null = null;
  probedAt: number | null = null;
  /**
   * Set when the container reports a running browser whose snapshot has not been
   * rebuilt into it yet (the usual state right after a control-plane restart).
   * The browser is not handed to a caller until the restore ran, and the idle
   * path refuses to snapshot-and-stop it so the pre-sleep tabs cannot be lost.
   */
  pendingRestore = false;
  /** savedAt of the snapshot the running browser was built from. */
  restoredSnapshotAt: number | null = null;
  /** Browser process identity the pending restore belongs to (from the snapshot). */
  pendingRestorePid: number | null = null;
  pendingRestoreStarttime: number | null = null;
  /**
   * Identity of the browser a stop is being attempted against, captured from a
   * fresh read-only probe immediately before the stop. A post-failure probe is
   * only allowed to declare the browser "still usable" when it reports this exact
   * process, so a recycled PID or a replacement browser is never adopted.
   */
  stopSourcePid: number | null = null;
  stopSourceStarttime: number | null = null;

  /**
   * True while the sandbox container itself is stopped (the whole-container idle
   * stop). Nothing in it can be probed, snapshotted or stopped, so every timer is
   * off until `containerStarted()`.
   */
  suspended = false;
  /** Set by a container stop: no sleep cycle may run before a reconcile succeeds again. */
  unproven = false;
  /** True while a sleep cycle waits on the reconcile it requires first. */
  sleepGating = false;

  disposed = false;

  constructor(opts: BrowserLifecycleOptions) {
    this.runtime = opts.runtime;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? {};
    this.enabled = opts.enabled ?? DEFAULTS.enabled;
    this.dirtyInputGraceMs = Math.max(0, opts.dirtyInputGraceMs ?? DEFAULTS.dirtyInputGraceMs);
    this.snapshotTimeoutMs = opts.snapshotTimeoutMs ?? DEFAULTS.snapshotTimeoutMs;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULTS.stopTimeoutMs;
    this.wakeTimeoutMs = opts.wakeTimeoutMs ?? DEFAULTS.wakeTimeoutMs;
    this.reconcileTimeoutMs = Math.max(0, opts.reconcileTimeoutMs ?? DEFAULTS.reconcileTimeoutMs);
    this.reconcileRetryMs = Math.max(1, opts.reconcileRetryMs ?? DEFAULTS.reconcileRetryMs);
    this.state = this.enabled ? "idle" : "awake";
  }
}

/** The lifecycle's own state-machine steps, handed to the delegates as callbacks. */
export interface LifecycleOps {
  fail(code: LifecycleErrorCode, raw?: unknown): { code: LifecycleErrorCode; message: string };
  clearError(): void;
  errorText(): string | null;
  setState(next: BrowserLifecycleState): void;
  emit(type: LifecycleEventType, message?: string, reason?: WakeFailureReason): void;
  cancelIdle(): void;
  cancelRetry(): void;
  scheduleIdle(): void;
  scheduleRetry(): void;
  armExpiry(): void;
  hasHolders(): boolean;
  resumeUsable(): void;
  reconcile(): Promise<void>;
  waitExclusive(): Promise<void>;
  status(): BrowserLifecycleStatus;
}
