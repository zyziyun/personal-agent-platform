/**
 * Turn, call and hold leases: the holds a caller takes in code and gives back by
 * id. They never expire on their own; only `release()` ends one.
 */

import type { LeaseKind } from "./options.js";

interface LeaseRecord {
  kind: LeaseKind;
  createdAt: number;
}

export class LeaseTable {
  #leases = new Map<string, LeaseRecord>();

  get size(): number {
    return this.#leases.size;
  }

  add(id: string, kind: LeaseKind, now: number): void {
    this.#leases.set(id, { kind, createdAt: now });
  }

  /** False when the id was unknown or already released. */
  delete(id: string): boolean {
    return this.#leases.delete(id);
  }

  /** How many leases of each kind are held. */
  counts(): { turns: number; calls: number; holds: number } {
    let turns = 0;
    let calls = 0;
    let holds = 0;
    for (const lease of this.#leases.values()) {
      if (lease.kind === "turn") turns += 1;
      else if (lease.kind === "call") calls += 1;
      else holds += 1;
    }
    return { turns, calls, holds };
  }
}
