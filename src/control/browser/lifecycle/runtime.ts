/**
 * The contract between the lifecycle state machine and the container side: what
 * a read-only probe reports, what a snapshot, a stop and a wake answer, and the
 * runtime interface that carries them out.
 */

import type { SnapshotWarning } from "../types.js";

export interface RuntimeStatus {
  ok: boolean;
  /**
   * `true` when a browser is proven to be running, `false` when the runtime
   * proved nothing is there, and `null` when ownership could not be established.
   * `null` is never treated as `false`: "cannot tell" must not make the next
   * caller start a second browser.
   */
  browserRunning: boolean | null;
  /** `owned` / `absent` / `unknown`; the runtime's own attribution verdict. */
  browserAttribution?: "owned" | "absent" | "unknown" | null;
  supervisorRunning: boolean;
  pid?: number | null;
  /** Start time of the running browser, so a recycled PID is never mistaken. */
  starttime?: number | null;
  version?: string | null;
  message?: string | null;
  /** savedAt of the snapshot the runtime holds for the *asleep* browser. */
  snapshotAt?: number | null;
  /** savedAt of the snapshot already applied to the running browser, if any. */
  restoredSnapshotAt?: number | null;
  /**
   * The runtime's own verdict that a restore is still owed. It is authoritative:
   * a snapshot merely existing on disk does not mean the running browser was
   * released, so this core never infers a pending restore from a file.
   */
  restorePending?: boolean;
  /**
   * Identity of the browser the pending restore belongs to, taken from the
   * snapshot. A restore is only owed for this exact process; a different
   * (newly started) browser is a fresh session, not a lost one.
   */
  pendingBrowserPid?: number | null;
  pendingBrowserStarttime?: number | null;
  /**
   * Schema of the snapshot on disk (null when there is none). A snapshot written
   * before the storage capture existed can never authorise a release.
   */
  snapshotSchema?: number | null;
  /**
   * True only when the snapshot carries a complete cookies/localStorage/IndexedDB
   * capture. A snapshot without it is a lossy snapshot: releasing on it would
   * log the user out, so the core refuses to sleep until a fresh one is taken.
   */
  snapshotHasStorage?: boolean;
  /** Content-free storage counts, for the UI (never cookies/localStorage values). */
  storageCounts?: {
    cookies: number;
    origins: number;
    localStorageEntries: number;
    indexedDbDatabases: number;
  } | null;
  /**
   * True while *another* process holds the cross-process transition lock (a
   * previous control plane that is still stopping/restoring). A read-only probe:
   * it never waits and never takes the lock.
   */
  transitionBusy?: boolean;
}

export interface SnapshotOutcome {
  ok: boolean;
  savedAt?: number | null;
  tabs?: number;
  skipped?: number;
  /** Pages nobody owns, untouched since the last wake, deliberately left out (never counted as skipped). */
  orphansDropped?: number;
  warnings?: SnapshotWarning[];
  /** True when the runtime refused the snapshot for a conservative reason. */
  blocked?: boolean;
  message?: string | null;
  /** False when the runtime could not confirm the real tab order. */
  orderVerified?: boolean;
  /**
   * Content-free storage counts of the snapshot that was just written. A capture
   * that could not export cookies/localStorage/IndexedDB fails outright instead
   * of reporting zero counts, so a successful snapshot always has these.
   */
  storageCounts?: {
    cookies: number;
    origins: number;
    localStorageEntries: number;
    indexedDbDatabases: number;
  } | null;
  /** Stable machine-readable refusal code (e.g. `snapshot_storage_missing`). */
  reason?: string | null;
}

export interface StopOutcome {
  ok: boolean;
  message?: string | null;
  /**
   * Stable refusal code from the runtime (e.g. `snapshot_storage_missing`). A
   * refusal is not a failure: the browser is still running and untouched, so the
   * core reports it as blocked rather than as an error.
   */
  reason?: string | null;
}

export interface WakeOutcome {
  ok: boolean;
  restoredTabs?: number | null;
  message?: string | null;
  /** Tabs this restore could not bring back (a failed wake that is otherwise fine). */
  failedTabs?: number;
  /** The runtime's reason for a failed wake (`deadline_exceeded`, …). */
  reason?: string | null;
}

/**
 * The container-side capabilities this state machine drives. Implementations must
 * be side-effect-free for `status()`, must never stop the container, and must not
 * force-kill the browser process.
 */
export interface BrowserRuntimeLike {
  /** Read-only probe. Must not start, wake or extend anything. */
  status(opts?: { timeoutMs?: number }): Promise<RuntimeStatus>;
  /**
   * Capture tabs/scroll/sessionStorage. Must never stop the browser. `policy`
   * overrides the configured unsubmitted-input policy for this one capture.
   */
  snapshot(opts?: { timeoutMs?: number; policy?: "block" | "warn" }): Promise<SnapshotOutcome>;
  /**
   * Release the browser. Refuses when no usable snapshot exists. The control
   * plane passes the identity it verified before the stop so the runtime can
   * re-check ownership immediately before signalling.
   */
  stop(opts?: { timeoutMs?: number; sourcePid?: number | null; sourceStarttime?: number | null }): Promise<StopOutcome>;
  /** Start the browser and rebuild tabs from the snapshot when one exists. */
  wake(opts?: { timeoutMs?: number }): Promise<WakeOutcome>;
}
