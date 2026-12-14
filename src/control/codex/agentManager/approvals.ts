import { randomId } from "../../auth/passwords.js";
import { t } from "../../i18n/index.js";
import { APPROVAL_TIMEOUT_MS, buildApprovalResponse, defaultDeny, type PendingRequestRow } from "./shared.js";
import type { AgentStore } from "./store.js";
import type { EventLog } from "./eventLog.js";
import type { TurnRouter } from "./routing.js";

/** Approvals Codex asks for: recorded, answered once, expired after a timeout or with the process that asked. */
export class Approvals {
  #approvalTimers = new Map<string, NodeJS.Timeout>();
  constructor(
    private readonly store: AgentStore,
    private readonly eventLog: EventLog,
    private readonly router: TurnRouter,
  ) {}

  /** The account whose conversation an approval request belongs to; null for an unknown request. */
  requestOwner(requestId: string): string | null {
    const row = this.store.db
      .prepare("SELECT c.owner_id FROM server_requests r JOIN conversations c ON c.id=r.conversation_id WHERE r.id=?")
      .get(requestId) as { owner_id: string } | undefined;
    return row?.owner_id ?? null;
  }

  handleServerRequest(id: string, method: string, params: unknown): void {
    const route = this.router.routeContext((params ?? {}) as Record<string, unknown>);
    if (!route) {
      // An approval we cannot attribute (unknown/aux thread, or several active
      // turns and no identity) is denied rather than shown for a random turn.
      this.store.codex.answer(id, defaultDeny(method));
      return;
    }
    const { conversationId, turnId } = route;
    const requestId = randomId("req");
    this.store.db
      .prepare(
        "INSERT INTO server_requests (id, conversation_id, turn_id, codex_request_id, method, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
      )
      .run(requestId, conversationId, turnId, id, method, JSON.stringify(params ?? null), Date.now());
    this.eventLog.appendEvent(conversationId, turnId, "approval.requested", { requestId, method, params });
    this.store.log.info("approval requested", { method, conversationId });

    const timer = setTimeout(() => {
      this.expireRequest(requestId);
    }, APPROVAL_TIMEOUT_MS);
    timer.unref?.();
    this.#approvalTimers.set(requestId, timer);
  }

  private expireRequest(requestId: string): void {
    const row = this.store.db.prepare("SELECT * FROM server_requests WHERE id = ?").get(requestId) as
      | {
          id: string;
          conversation_id: string;
          turn_id: string | null;
          codex_request_id: string;
          method: string;
          status: string;
        }
      | undefined;
    if (!row || row.status !== "pending") return;
    this.store.codex.answer(row.codex_request_id, defaultDeny(row.method));
    this.store.db
      .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
      .run(Date.now(), requestId);
    this.#approvalTimers.delete(requestId);
    this.eventLog.appendEvent(row.conversation_id, row.turn_id, "approval.resolved", {
      requestId,
      decision: "expired",
    });
  }

  listPendingRequests(conversationId?: string): PendingRequestRow[] {
    const rows = (
      conversationId
        ? this.store.db
            .prepare(
              "SELECT * FROM server_requests WHERE status = 'pending' AND conversation_id = ? ORDER BY created_at ASC",
            )
            .all(conversationId)
        : this.store.db.prepare("SELECT * FROM server_requests WHERE status = 'pending' ORDER BY created_at ASC").all()
    ) as Array<{
      id: string;
      conversation_id: string;
      turn_id: string | null;
      codex_request_id: string;
      method: string;
      payload: string;
      status: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      conversation_id: r.conversation_id,
      turn_id: r.turn_id,
      codex_request_id: r.codex_request_id,
      method: r.method,
      payload: JSON.parse(r.payload) as unknown,
      status: r.status,
      created_at: r.created_at,
    }));
  }

  /**
   * Map a simple UI decision onto the method-specific response shape Codex expects.
   * Answers are idempotent: an already-resolved request is reported as such.
   */
  respondToRequest(requestId: string, decision: string, extra?: unknown): { ok: boolean; message: string } {
    const row = this.store.db.prepare("SELECT * FROM server_requests WHERE id = ?").get(requestId) as
      | {
          id: string;
          conversation_id: string;
          turn_id: string | null;
          codex_request_id: string;
          method: string;
          payload: string;
          status: string;
        }
      | undefined;
    if (!row) return { ok: false, message: t().agent.approval.missing };
    if (row.status !== "pending") return { ok: false, message: t().agent.approval.handled };

    const response = buildApprovalResponse(row.method, decision, extra);
    if (!response) return { ok: false, message: t().agent.approval.unsupported(row.method) };
    if (!this.store.codex.answer(row.codex_request_id, response)) {
      this.store.db
        .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
        .run(Date.now(), requestId);
      this.eventLog.appendEvent(row.conversation_id, row.turn_id, "approval.resolved", {
        requestId,
        decision: "expired",
      });
      return { ok: false, message: t().agent.approval.expired };
    }
    const timer = this.#approvalTimers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      this.#approvalTimers.delete(requestId);
    }
    this.store.db
      .prepare("UPDATE server_requests SET status = 'answered', response = ?, resolved_at = ? WHERE id = ?")
      .run(JSON.stringify(response), Date.now(), requestId);
    this.eventLog.appendEvent(row.conversation_id, row.turn_id, "approval.resolved", { requestId, decision, response });
    return { ok: true, message: t().agent.approval.done };
  }

  /**
   * Approvals held by a dead Codex process can never be answered; they are
   * resolved now instead of leaving the UI waiting for the 15 minute timeout.
   */
  expireAll(): void {
    for (const request of this.listPendingRequests()) {
      this.store.codex.answer(request.codex_request_id, defaultDeny(request.method));
      const timer = this.#approvalTimers.get(request.id);
      if (timer) {
        clearTimeout(timer);
        this.#approvalTimers.delete(request.id);
      }
      this.store.db
        .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
        .run(Date.now(), request.id);
      this.eventLog.appendEvent(request.conversation_id, request.turn_id, "approval.resolved", {
        requestId: request.id,
        decision: "expired",
        reason: "codex_disconnected",
      });
    }
  }

  close(): void {
    for (const timer of this.#approvalTimers.values()) clearTimeout(timer);
    this.#approvalTimers.clear();
  }
}
