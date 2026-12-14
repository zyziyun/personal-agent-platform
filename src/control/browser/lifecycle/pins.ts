/**
 * Pins: explicit holds for work the control plane cannot observe (a terminal
 * driving CDP, a background script). A pin lasts until it is released, or until
 * its TTL when it was given one.
 *
 * This table only keeps the records. The lifecycle decides what a change means
 * for the browser and reports the events.
 */

import type { PinLease } from "../types.js";

export class PinTable {
  #pins = new Map<string, PinLease>();

  get size(): number {
    return this.#pins.size;
  }

  add(id: string, note: string, now: number, ttlMs?: number): PinLease {
    const created: PinLease = {
      id,
      note,
      createdAt: now,
      expiresAt: ttlMs && ttlMs > 0 ? now + ttlMs : Number.POSITIVE_INFINITY,
    };
    this.#pins.set(id, created);
    return created;
  }

  /** False when the id was unknown or already released. */
  delete(id: string): boolean {
    return this.#pins.delete(id);
  }

  /** The first unexpired pin with exactly this note. */
  findLive(note: string, now: number): PinLease | undefined {
    for (const existing of this.#pins.values()) {
      if (existing.note === note && existing.expiresAt > now) return existing;
    }
    return undefined;
  }

  /** Drop the pins with exactly this note; returns how many were dropped. */
  deleteNote(note: string): number {
    let removed = 0;
    for (const [id, pin] of [...this.#pins]) {
      if (pin.note !== note) continue;
      this.#pins.delete(id);
      removed += 1;
    }
    return removed;
  }

  /** Pins that have not expired. */
  live(now: number): PinLease[] {
    return [...this.#pins.values()].filter((p) => p.expiresAt > now);
  }

  /** Drop expired pins; returns how many expired. */
  prune(now: number): number {
    let expired = 0;
    for (const [id, pin] of [...this.#pins]) {
      if (pin.expiresAt <= now) {
        this.#pins.delete(id);
        expired += 1;
      }
    }
    return expired;
  }

  /** When the first pin with a TTL runs out, or null when none has one. */
  earliestExpiry(): number | null {
    let earliest: number | null = null;
    for (const pin of this.#pins.values()) {
      if (!Number.isFinite(pin.expiresAt)) continue;
      if (earliest === null || pin.expiresAt < earliest) earliest = pin.expiresAt;
    }
    return earliest;
  }
}
