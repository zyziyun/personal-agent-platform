/**
 * Viewer leases: a visible browser panel in one window, kept alive by heartbeats.
 * A viewer that stops heartbeating for `ttlMs` stops counting. Released viewers
 * leave a tombstone, so a heartbeat that was already on the wire cannot rebuild
 * the lease the panel just gave up; the tombstone expires with the same TTL so a
 * genuinely new panel can still register.
 *
 * This table only keeps the records. The lifecycle decides what a change means
 * for the browser and reports the events.
 */

import type { ViewerLease } from "../types.js";

/** What a heartbeat did to the table. */
export type ViewerTouch =
  | { kind: "stale" }
  | { kind: "refreshed"; lease: ViewerLease; rejoined: boolean }
  | { kind: "tombstoned" }
  | { kind: "joined"; lease: ViewerLease };

/** What a release did to the table. */
export type ViewerRelease = "none" | "stale" | "released";

export class ViewerTable {
  #ttlMs: number;
  #viewers = new Map<string, ViewerLease>();
  #tombstones = new Map<string, { generation: number; at: number }>();

  constructor(ttlMs: number) {
    this.#ttlMs = ttlMs;
  }

  get size(): number {
    return this.#viewers.size;
  }

  /**
   * Register or refresh a viewer. A heartbeat from an older generation than the
   * live one, or from a generation that was already released, changes nothing.
   */
  touch(id: string, sessionId: string, generation: number, now: number): ViewerTouch {
    const key = JSON.stringify([sessionId, id]);
    const live = this.#viewers.get(key);
    if (live) {
      if (generation < live.generation) return { kind: "stale" };
      const next: ViewerLease = { id, sessionId, seenAt: now, generation };
      this.#viewers.set(key, next);
      return { kind: "refreshed", lease: next, rejoined: generation > live.generation };
    }
    const tombstone = this.#tombstones.get(key);
    if (tombstone && generation <= tombstone.generation) return { kind: "tombstoned" };
    this.#tombstones.delete(key);
    const created: ViewerLease = { id, sessionId, seenAt: now, generation };
    this.#viewers.set(key, created);
    return { kind: "joined", lease: created };
  }

  /**
   * Drop a viewer. A release from an incarnation older than the live one is
   * `stale` and keeps the newer lease; a release for a viewer that is not held
   * still leaves a tombstone for its generation.
   */
  release(id: string, generation: number | undefined, sessionId: string | undefined, now: number): ViewerRelease {
    // Omitted session is reserved for trusted in-process cleanup. HTTP always supplies it.
    const owner = sessionId ?? [...this.#viewers.values()].find((v) => v.id === id)?.sessionId;
    if (!owner) return "none";
    const key = JSON.stringify([owner, id]);
    const viewer = this.#viewers.get(key);
    if (!viewer) {
      // Nothing is held. Record a tombstone for the released generation (when
      // known) so a heartbeat that was already on the wire is rejected instead of
      // rebuilding the lease the panel just gave up.
      if (typeof generation === "number" && generation > 0) {
        const existing = this.#tombstones.get(key);
        if (!existing || generation > existing.generation) {
          this.#tombstones.set(key, { generation, at: now });
        }
      }
      return "none";
    }
    // A late release from an already-superseded incarnation: ignore it and keep
    // the newer panel's lease intact.
    if (typeof generation === "number" && generation < viewer.generation) return "stale";
    this.#viewers.delete(key);
    this.#tombstones.set(key, {
      generation: Math.max(viewer.generation, generation ?? 0),
      at: now,
    });
    return "released";
  }

  /** Drop every viewer of a session; returns how many were dropped. */
  releaseSession(sessionId: string, now: number): number {
    let dropped = 0;
    for (const [id, viewer] of [...this.#viewers]) {
      if (viewer.sessionId !== sessionId) continue;
      this.#viewers.delete(id);
      this.#tombstones.set(id, { generation: viewer.generation, at: now });
      dropped += 1;
    }
    return dropped;
  }

  /** Viewers that heartbeated within the TTL. */
  live(now: number): ViewerLease[] {
    return [...this.#viewers.values()].filter((v) => now - v.seenAt < this.#ttlMs);
  }

  /** Drop expired tombstones and viewers; returns how many viewers expired. */
  prune(now: number): number {
    for (const [id, tomb] of [...this.#tombstones]) {
      if (now - tomb.at >= this.#ttlMs) this.#tombstones.delete(id);
    }
    let expired = 0;
    for (const [id, viewer] of [...this.#viewers]) {
      // >= not >: the expiry timer fires exactly at `seenAt + ttl`, so a strict
      // comparison would leave the lease in place and re-arm a 0ms timer forever.
      if (now - viewer.seenAt >= this.#ttlMs) {
        this.#viewers.delete(id);
        expired += 1;
      }
    }
    return expired;
  }

  /** When the first viewer runs out, or null without viewers. */
  earliestExpiry(): number | null {
    let earliest: number | null = null;
    for (const viewer of this.#viewers.values()) {
      const at = viewer.seenAt + this.#ttlMs;
      if (earliest === null || at < earliest) earliest = at;
    }
    return earliest;
  }
}
