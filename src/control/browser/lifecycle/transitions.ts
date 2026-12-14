/**
 * The two physical transitions of the browser lifecycle: the wake that rebuilds
 * the browser from its snapshot (`runWake`) and the sleep cycle that snapshots
 * and releases it (`sleepCycle`), with the read-only probes the stop relies on.
 * `BrowserLifecycle` keeps both single-flight; these only run one attempt.
 */

import type { SnapshotWarning } from "../types.js";
import { wakeFailureReason } from "./events.js";
import type { WakeFailureReason } from "./events.js";
import { blockMessage, errorMessage, sanitizeDetail, WakeRefused } from "./messages.js";
import type { SleepOutcome } from "./options.js";
import { matchesKnownIdentity, snapshotRefusalCode, stopRefusalCode, stopSourceOf } from "./probes.js";
import type { StopSource } from "./probes.js";
import { adoptRuntimeStatus, forgetPendingIdentity } from "./reconcile.js";
import type { RuntimeStatus } from "./runtime.js";
import type { LifecycleFields, LifecycleOps } from "./state.js";

/**
 * Restores of one snapshot after which the runtime gives up a tab that keeps
 * failing (browser-runtime.py RESTORE_TAB_MAX_ATTEMPTS), so the browser comes back
 * without it. A wake spends them at once: spread over separate wakes, every try
 * would fail the task that needed the browser (a daily task, for days). A restore that ran out of
 * time is resumed the same way: its progress is kept, and a cold start on a slow sandbox host (the
 * container, Chromium, then every tab) can take longer than one budget.
 */
const WAKE_TAB_TRIES = 3;

/** One wake attempt: start (or restore into) the browser, retrying an unfinished restore. */
export async function runWake(s: LifecycleFields, ops: LifecycleOps): Promise<void> {
  await ops.waitExclusive();
  ops.cancelRetry();
  // `restoring into a running browser` is the post-restart reconciliation
  // case: Chromium is up but its tabs still have to be rebuilt.
  const intoRunning = !s.asleep;
  ops.setState("restoring");
  ops.emit(
    "wake.started",
    intoRunning ? "restoring the snapshot into the running browser" : "starting and restoring the browser",
  );
  let failure: WakeFailureReason = "other";
  try {
    let res = await s.runtime.wake({ timeoutMs: s.wakeTimeoutMs });
    // Only tabs failed (a sign-in page that no longer takes its saved session, say), the browser
    // MCP was not answering yet once the tabs were back, or the budget ran out: try again now; the
    // runtime resumes the restore where it stopped and gives a failing tab up on its last try.
    const resumable = (r: typeof res) =>
      !r.ok && (r.reason === "deadline_exceeded" || r.reason === "mcp_unready" || (r.failedTabs ?? 0) > 0);
    for (let tries = 1; resumable(res) && tries < WAKE_TAB_TRIES; tries++) {
      s.log.warn?.("browser restore unfinished; trying again", {
        reason: res.reason ?? "tabs",
        failedTabs: res.failedTabs,
        attempt: tries + 1,
      });
      res = await s.runtime.wake({ timeoutMs: s.wakeTimeoutMs });
    }
    if (!res.ok) {
      // Reject with the fixed, secret-free text: the caller (and its logs)
      // must never receive a container message that can embed a page URL.
      // (Only here: recorded before the check, every successful wake logged a failure.)
      failure = wakeFailureReason(res);
      throw new WakeRefused(ops.fail("wake_failed", res.message).message);
    }
    s.asleep = false;
    s.pendingRestore = false;
    s.restoredSnapshotAt = s.snapshotAt;
    // A completed wake proves the browser is up; recording it keeps the
    // status honest without another probe.
    s.browserRunning = true;
    s.probedAt = s.clock.now();
    forgetPendingIdentity(s);
    s.epoch += 1;
    ops.clearError();
    ops.setState("awake");
    ops.emit("wake.done", "browser restored");
    if (ops.hasHolders()) ops.cancelIdle();
    else ops.scheduleIdle();
  } catch (err) {
    // Keep the snapshot and the asleep flag: the next ready() retries the
    // restore instead of pretending the browser is usable.
    const known = err instanceof WakeRefused;
    const { message } = known ? ops.fail("wake_failed") : ops.fail("wake_failed", err);
    s.pendingRestore = true;
    ops.setState("error");
    s.log.error?.("browser restore failed", { error: message, reason: failure });
    ops.emit("wake.failed", message, failure);
    // Always throw the fixed, secret-free sentence. A runtime that rejects
    // with a raw Error must never hand a page URL or token to the caller.
    throw new Error(message);
  }
}

export async function sleepCycle(s: LifecycleFields, ops: LifecycleOps): Promise<SleepOutcome> {
  await ops.waitExclusive();
  if (s.suspended) {
    // The container is stopped: there is nothing to snapshot or release.
    return { verdict: "cancelled", message: null, warnings: s.warnings, savedAt: s.snapshotAt };
  }
  if (s.unproven) {
    // The container stopped since the last reconcile: the browser running now
    // may still owe the restore of the snapshot holding the user's tabs, and
    // snapshotting it would overwrite that snapshot. Reconcile first.
    s.sleepGating = true;
    try {
      await ops.reconcile();
    } catch {
      const message = ops.errorText() ?? errorMessage("reconcile_failed");
      ops.emit("sleep.blocked", message);
      ops.scheduleRetry();
      return { verdict: "blocked", message, warnings: s.warnings, savedAt: s.snapshotAt };
    } finally {
      s.sleepGating = false;
    }
  }
  if (s.asleep) {
    return { verdict: "asleep", message: null, warnings: s.warnings, savedAt: s.snapshotAt };
  }
  if (s.pendingRestore) {
    // Snapshotting now would overwrite the snapshot the user's tabs live in
    // with whatever this stale browser happens to show. Refuse, surface it and
    // retry later; the next ready() rebuilds the tabs first.
    const { message } = ops.fail("restore_pending");
    ops.emit("sleep.blocked", message);
    ops.scheduleRetry();
    return { verdict: "blocked", message, warnings: s.warnings, savedAt: s.snapshotAt };
  }
  ops.cancelIdle();
  ops.setState("snapshotting");
  ops.emit("sleep.started", "saving the browser snapshot");

  let snap = await s.runtime.snapshot({ timeoutMs: s.snapshotTimeoutMs });
  if (snap.blocked && snap.reason === "dirty_input") {
    // A page that looks typed-in must not pin the browser forever (a reader's
    // page box counts too): once nobody has held the browser for the grace
    // period, release it anyway.
    const now = s.clock.now();
    s.dirtySince ??= now;
    if (now - s.dirtySince >= s.dirtyInputGraceMs) {
      s.log.info?.("releasing despite unsubmitted input", {
        blockedSeconds: Math.round((now - s.dirtySince) / 1000),
      });
      snap = await s.runtime.snapshot({ timeoutMs: s.snapshotTimeoutMs, policy: "warn" });
    }
  }
  const code = snapshotRefusalCode(snap);
  if (code !== null) {
    // A snapshot we cannot trust must never be followed by a stop.
    const failure = ops.fail(code, snap.message);
    // Only allowlisted, static text reaches the UI; runtime messages may
    // contain URLs or storage. Do not retain warnings from an older snapshot.
    const reason = snap.blocked && snap.reason ? snap.reason : null;
    const detail = reason !== null ? blockMessage(reason) : undefined;
    const message = detail ?? failure.message;
    s.lastErrorReason = detail ? reason : null;
    s.warnings = detail ? [{ code: reason as SnapshotWarning["code"], message: detail, tabIndex: null }] : [];
    s.warningReason = detail ? reason : null;
    ops.setState("error");
    s.log.warn?.("browser snapshot failed; keeping the browser running", { error: message });
    ops.emit("sleep.failed", message);
    ops.scheduleRetry();
    ops.armExpiry();
    return { verdict: "error", message, warnings: s.warnings, savedAt: s.snapshotAt };
  }
  s.snapshotAt = snap.savedAt ?? s.clock.now();
  s.warnings = snap.warnings ?? [];
  s.warningReason = null;
  s.unrestoredTabCount = snap.skipped ?? 0;
  s.snapshotHasStorage = snap.storageCounts != null;
  s.storageCounts = snap.storageCounts ?? null;
  s.dirtySince = null;
  ops.clearError();
  if (snap.orphansDropped) s.log.info?.("left pages nobody owns out of the snapshot", { dropped: snap.orphansDropped });

  // A shutdown mid-snapshot must not start a stop: the cycle no longer owns
  // the browser's fate and shutting the control plane down is not a reason to
  // release a browser the operator may still be using.
  if (s.disposed) {
    ops.emit("sleep.cancelled", "lifecycle disposed; release cancelled");
    return {
      verdict: "cancelled",
      message: "lifecycle disposed; release cancelled",
      warnings: s.warnings,
      savedAt: s.snapshotAt,
    };
  }

  // Re-check holders *after* the snapshot: a lease that arrived while we were
  // snapshotting means the user is back, so the stop is cancelled. Nothing can
  // override this - there is no force path.
  if (ops.hasHolders() || !s.enabled) {
    ops.clearError();
    ops.setState("awake");
    ops.emit("sleep.cancelled", "browser held again during the snapshot; release cancelled");
    return {
      verdict: "cancelled",
      message: "browser held again during the snapshot; release cancelled",
      warnings: s.warnings,
      savedAt: s.snapshotAt,
    };
  }

  // Prove *which* browser is about to be released before asking for the stop.
  // Without a fully attributed source the runtime could release a process the
  // user is still typing in, so an inconclusive probe refuses instead.
  const source = await captureStopSource(s);
  // The probe can take as long as the stop timeout: a lease taken meanwhile
  // (a turn starting) must still cancel the stop, exactly as after the snapshot.
  if (ops.hasHolders() || !s.enabled || s.disposed) {
    ops.clearError();
    ops.setState("awake");
    ops.emit("sleep.cancelled", "browser held again while it was being checked; release cancelled");
    return {
      verdict: "cancelled",
      message: "browser held again while it was being checked; release cancelled",
      warnings: s.warnings,
      savedAt: s.snapshotAt,
    };
  }
  if (source.kind === "already-gone") {
    // The release already happened; nothing is left to signal. Record it and let
    // the next caller rebuild from the snapshot we just wrote.
    s.asleep = true;
    s.restoredSnapshotAt = null;
    s.epoch += 1;
    s.browserRunning = false;
    ops.clearError();
    ops.setState("asleep");
    ops.emit("sleep.done", "browser was already stopped; now asleep");
    return { verdict: "asleep", message: null, warnings: s.warnings, savedAt: s.snapshotAt };
  }
  if (source.kind !== "ready") {
    const { message } = ops.fail(stopRefusalCode(source.kind));
    s.log.warn?.("browser stop blocked", { reason: source.kind });
    // Never keep a stale `snapshotting` label: the browser is still up and needs
    // to look usable-with-a-caveat, not mid-transition.
    if (source.kind === "restore-owed") {
      s.pendingRestore = true;
      ops.cancelIdle();
      ops.setState("awake");
    } else {
      // A refusal leaves the browser running and usable; only an unattributable
      // browser is a real error. Everything retries on the idle countdown.
      ops.setState(source.kind === "unknown" ? "error" : "awake");
      ops.scheduleRetry();
      ops.armExpiry();
    }
    ops.emit("sleep.blocked", message);
    return {
      verdict: source.kind === "unknown" ? "error" : "blocked",
      message,
      warnings: s.warnings,
      savedAt: s.snapshotAt,
    };
  }
  s.stopSourcePid = source.pid;
  s.stopSourceStarttime = source.starttime;

  const stopped = await s.runtime.stop({
    timeoutMs: s.stopTimeoutMs,
    sourcePid: source.pid,
    sourceStarttime: source.starttime,
  });
  if (!stopped.ok && stopped.reason === "snapshot_storage_missing") {
    // The helper refuses to release on a snapshot it cannot vouch for. The
    // browser was never signalled, so this is a refusal, not a failure: report
    // it as blocked and leave the browser running.
    const { message } = ops.fail("snapshot_storage_missing", stopped.message);
    ops.setState("awake");
    ops.scheduleRetry();
    ops.armExpiry();
    ops.emit("sleep.blocked", message);
    return { verdict: "blocked", message, warnings: s.warnings, savedAt: s.snapshotAt };
  }
  if (!stopped.ok) {
    // A failed stop does NOT prove the browser is still running: it may have
    // exited half-way. Re-probe before claiming anything, and when the probe is
    // inconclusive stay fail-closed (asleep) so callers wake instead of writing
    // into a browser that may be gone.
    const { message } = ops.fail("stop_failed", stopped.message);
    const probe = await probeAfterFailedStop(s);
    if (probe.usable) {
      // The probe says the browser is the exact process we were dealing with
      // and the runtime owes no restore: it never went away, so the next caller
      // may use it. The failure stays visible but the browser is not "asleep".
      s.browserRunning = true;
      ops.setState("error");
      s.log.warn?.("browser stop failed; the same browser is still running", { error: message });
      ops.emit("sleep.failed", message);
      ops.scheduleRetry();
      ops.armExpiry();
      return { verdict: "error", message, warnings: s.warnings, savedAt: s.snapshotAt };
    }
    // Half-stopped, a process we cannot vouch for (different PID/starttime), or
    // unknown: stay fail-closed. `asleep` makes the next ready() run a restore
    // instead of handing out a browser whose state we cannot account for.
    s.asleep = true;
    s.browserRunning = probe.running;
    if (probe.running === true && !probe.identityMatches) {
      // Something is listening, but it is not the browser this lifecycle was
      // tracking. Do not adopt it as usable; require a restore first.
      s.pendingRestore = true;
      forgetPendingIdentity(s);
    }
    s.epoch += 1;
    ops.setState("error");
    s.log.warn?.("browser stop unconfirmed; will restore before next use", { error: message });
    ops.emit("sleep.failed", message);
    return { verdict: "error", message, warnings: s.warnings, savedAt: s.snapshotAt };
  }

  s.asleep = true;
  s.restoredSnapshotAt = null;
  s.epoch += 1;
  s.browserRunning = false;
  s.stopSourcePid = null;
  s.stopSourceStarttime = null;
  ops.setState("asleep");
  ops.emit("sleep.done", "browser released");
  return { verdict: "asleep", message: null, warnings: s.warnings, savedAt: s.snapshotAt };
}

/**
 * Read-only probe used after a failed stop. It returns the whole picture, not
 * just "something is running": a running process is only usable when the
 * runtime also says there is no owed restore and its identity matches what we
 * were dealing with. Anything else stays fail-closed.
 */
export async function probeAfterFailedStop(s: LifecycleFields): Promise<{
  running: boolean | null;
  usable: boolean;
  identityMatches: boolean;
}> {
  try {
    const res = await s.runtime.status({ timeoutMs: s.stopTimeoutMs });
    if (!res.ok) {
      s.browserRunning = null;
      s.probedAt = s.clock.now();
      return { running: null, usable: false, identityMatches: false };
    }
    s.probedAt = s.clock.now();
    s.browserRunning = res.browserRunning;
    if (typeof res.snapshotAt === "number" && s.snapshotAt === null) s.snapshotAt = res.snapshotAt;
    if (res.browserRunning !== true) {
      // `false` means it is gone; `null` means we cannot tell. Neither is usable,
      // and the caller keeps them distinct in the status it reports.
      return { running: res.browserRunning === false ? false : null, usable: false, identityMatches: false };
    }
    // Identity: the browser we were about to stop must still be the same one,
    // otherwise we are looking at a process we never accounted for.
    const identityMatches = matchesKnownIdentity(res, {
      asleep: s.asleep,
      stopSourcePid: s.stopSourcePid,
      stopSourceStarttime: s.stopSourceStarttime,
      pendingRestorePid: s.pendingRestorePid,
      pendingRestoreStarttime: s.pendingRestoreStarttime,
    });
    const owed = res.restorePending === true;
    return { running: true, usable: identityMatches && !owed, identityMatches };
  } catch (err) {
    s.log.warn?.("browser status probe failed", { detail: sanitizeDetail(err) });
    return { running: null, usable: false, identityMatches: false };
  }
}

/**
 * Read-only probe taken immediately before a stop; `stopSourceOf` names what it
 * proves. A probe that fails or does not answer proves nothing (`unknown`).
 */
export async function captureStopSource(s: LifecycleFields): Promise<StopSource> {
  let res: RuntimeStatus;
  try {
    res = await s.runtime.status({ timeoutMs: s.stopTimeoutMs });
  } catch (err) {
    s.log.warn?.("pre-stop browser probe failed", { detail: sanitizeDetail(err) });
    return { kind: "unknown" };
  }
  if (!res.ok) return { kind: "unknown" };
  s.probedAt = s.clock.now();
  adoptRuntimeStatus(s, res);
  return stopSourceOf(res);
}
