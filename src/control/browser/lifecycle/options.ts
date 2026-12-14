/** What callers hold, what a sleep cycle answers, and how a lifecycle is configured. */

import type { SnapshotWarning } from "../types.js";
import type { LifecycleClock, LifecycleEvent, LifecycleLogger } from "./events.js";
import type { BrowserRuntimeLike } from "./runtime.js";

export type LeaseKind = "turn" | "call" | "hold";

export interface Lease {
  readonly id: string;
  readonly kind: LeaseKind;
  /** Idempotent; a second call is a no-op. */
  release(): void;
}

export type SleepVerdict = "asleep" | "cancelled" | "blocked" | "error";

export interface SleepOutcome {
  verdict: SleepVerdict;
  message: string | null;
  warnings: SnapshotWarning[];
  savedAt: number | null;
}

export interface BrowserLifecycleOptions {
  runtime: BrowserRuntimeLike;
  /** `false` makes every operation a no-op that reports `enabled: false`. */
  enabled?: boolean;
  /** Quiet period with no holders before the browser is released. */
  idleMs?: number;
  /**
   * `false` keeps the browser resident: nothing holding it is not a reason to
   * stop it, so cookies (session ones included) live on in the same process
   * instead of depending on a snapshot being exported and imported intact.
   */
  releaseWhenIdle?: boolean;
  /** A viewer lease that is not refreshed within this window stops counting. */
  viewerTtlMs?: number;
  /** Delay before an automatic retry after a failed sleep/wake. */
  retryDelayMs?: number;
  /**
   * How long a release may stay blocked by unsubmitted input with nobody using
   * the browser. After that the snapshot is taken anyway (the typed text is the
   * only loss); any new holder starts the wait over.
   */
  dirtyInputGraceMs?: number;
  clock?: LifecycleClock;
  log?: LifecycleLogger;
  onEvent?: (event: LifecycleEvent) => void;
  snapshotTimeoutMs?: number;
  stopTimeoutMs?: number;
  wakeTimeoutMs?: number;
  /** Stable id generator, injectable so tests get deterministic lease ids. */
  newId?: () => string;
  /**
   * Budget for the one-shot read-only reconcile barrier that runs before the
   * first real browser use. It retries only while another process is finishing a
   * transition; it never wakes the browser and never blocks `status()`.
   */
  reconcileTimeoutMs?: number;
  /** Delay between reconcile retries while a transition is still in flight. */
  reconcileRetryMs?: number;
}

/** The values an option takes when the caller leaves it out. */
export const DEFAULTS = {
  enabled: true,
  idleMs: 180_000,
  releaseWhenIdle: true,
  viewerTtlMs: 60_000,
  retryDelayMs: 60_000,
  dirtyInputGraceMs: 30 * 60_000,
  snapshotTimeoutMs: 45_000,
  stopTimeoutMs: 30_000,
  wakeTimeoutMs: 90_000,
  reconcileTimeoutMs: 15_000,
  reconcileRetryMs: 500,
};
