import type { Router } from "express";
import { createHash } from "node:crypto";
import {
  InvalidConversationTitleError,
  normalizeConversationTitle,
  TurnConflictError,
  TurnInputUnsupportedError,
} from "../../codex/manager.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, ctxOf, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** The main session, legacy conversations, their turns and approvals. */
export function mountConversationsRoutes(router: Router, scope: ApiScope): void {
  const { context, agent, browserState } = scope;

  router.get(
    "/main",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
      const limit = Number(req.query.limit ?? 20);
      const page = context.tasks.list(
        Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER,
        ctxOf(req).session!.ownerId,
        Number.isSafeInteger(limit) && limit >= 1 && limit <= 20 ? limit : 20,
      );
      // An account with nothing yet (a new one, above all) answers without asking the sandbox about tabs.
      const tasks = page.tasks.length
        ? page.tasks.map((await browserState(ctxOf(req).session!.ownerId)).decorate)
        : page.tasks;
      // A poll names the version it holds; an unchanged feed answers in a few bytes instead of the whole page.
      const body = { mode: "tasks", ...page, tasks };
      const version = createHash("sha256").update(JSON.stringify(body)).digest("base64url").slice(0, 22);
      res.setHeader("Cache-Control", "no-store");
      res.json(req.query.v === version ? { mode: "tasks", unchanged: true, version } : { ...body, version });
    }),
  );
  // The files page: the main session's messages that hold files, one page at a time.
  router.get("/main/files", requireKind("primary"), requireSession, (req, res) => {
    const before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
    res.setHeader("Cache-Control", "no-store");
    res.json(
      context.tasks.files(
        ctxOf(req).session!.ownerId,
        Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER,
      ),
    );
  });

  router.get(
    "/conversations",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const includeArchived = req.query.archived === "1";
      res.json({
        conversations: agent
          .listConversations(includeArchived)
          .filter((c) => c.owner_id === ctxOf(req).session!.ownerId),
      });
    }),
  );

  router.post(
    "/conversations",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const title = typeof req.body?.title === "string" ? req.body.title : "";
      const model = typeof req.body?.model === "string" ? req.body.model : null;
      const cwd = typeof req.body?.cwd === "string" ? req.body.cwd : null;
      const { conversation, reused } = agent.getOrCreateConversation({ title, model, cwd });
      res.status(reused ? 200 : 201).json({ conversation, reused });
    }),
  );

  router.get(
    "/conversations/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const conversation = agent.getConversation(param(req, "id"));
      if (!conversation) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({
        conversation,
        turns: agent.listTurns(conversation.id),
        approvals: agent.listPendingRequests(conversation.id),
      });
    }),
  );

  router.patch(
    "/conversations/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const id = param(req, "id");
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (context.tasks.ownsConversation(id)) {
        res.status(409).json({ error: "managed_task", message: t().http.tasks.managedTask });
        return;
      }
      if ("title" in body) {
        if (typeof body.title !== "string") {
          res.status(400).json({ error: "invalid_title", message: t().http.tasks.titleNotString });
          return;
        }
        // Validate before any mutation, so a rejected title never renames the
        // conversation or marks it as manually titled.
        let title: string;
        try {
          title = normalizeConversationTitle(body.title);
        } catch (err) {
          if (!(err instanceof InvalidConversationTitleError)) throw err;
          res.status(400).json({ error: "invalid_title", message: err.message });
          return;
        }
        const renamed = agent.renameConversation(id, title);
        if (renamed.conflict) {
          res.status(409).json({
            error: "conversation_conflict",
            message: t().http.tasks.renameConflict,
          });
          return;
        }
      }
      if (typeof body.archived === "boolean") {
        if (body.archived) {
          agent.archiveConversation(id, true);
        } else {
          const restored = agent.restoreConversation(id);
          if (restored.conflict) {
            res.status(409).json({
              error: "conversation_conflict",
              message: t().http.tasks.restoreConflict,
            });
            return;
          }
        }
      }
      const conversation = agent.getConversation(id);
      if (!conversation) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({ conversation });
    }),
  );

  router.get(
    "/conversations/:id/turns",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      res.json({ turns: agent.listTurns(param(req, "id")) });
    }),
  );

  router.post(
    "/conversations/:id/turns",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const conversationId = param(req, "id");
      const text = typeof req.body?.text === "string" ? req.body.text : "";
      if (context.tasks.ownsConversation(conversationId)) {
        res.status(409).json({ error: "managed_task", message: t().http.tasks.relatedInMain });
        return;
      }
      const clientMessageId =
        typeof req.body?.clientMessageId === "string" && req.body.clientMessageId
          ? req.body.clientMessageId
          : `cm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const attachments = Array.isArray(req.body?.attachments)
        ? (req.body.attachments as Array<{ path?: string; kind?: string; name?: string }>)
            .filter((a) => typeof a?.path === "string")
            .map((a) => ({
              path: a.path as string,
              kind: a.kind === "image" ? ("image" as const) : ("file" as const),
              name: a.name ?? "",
            }))
        : [];
      if (!text.trim() && attachments.length === 0) {
        res.status(400).json({ error: "empty_message", message: t().http.tasks.emptyMessage });
        return;
      }
      try {
        // Model and effort are intentionally NOT read from the request: the saved
        // unified config is the single source of truth for later messages, so an
        // older client still sending them cannot bypass the config page.
        const { turn, duplicate } = agent.submitTurn({
          conversationId,
          text,
          clientMessageId,
          attachments,
          cwd: typeof req.body?.cwd === "string" ? req.body.cwd : null,
        });
        res.status(duplicate ? 200 : 202).json({ turn, duplicate });
      } catch (err) {
        if (err instanceof TurnConflictError) {
          res.status(409).json({ error: "message_id_conflict", message: err.message });
          return;
        }
        // A submission the selected model cannot run is a client error, not a
        // server failure: report it plainly with the model's own constraint.
        if (err instanceof TurnInputUnsupportedError) {
          res.status(400).json({ error: "input_unsupported", message: err.message });
          return;
        }
        res.status(400).json({ error: "submit_failed", message: err instanceof Error ? err.message : String(err) });
      }
    }),
  );

  router.post(
    "/conversations/:id/interrupt",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const result = await agent.interrupt(param(req, "id"));
      res.status(result.ok ? 200 : 409).json(result);
    }),
  );

  // ------------------------------------------------------------- approvals

  router.get(
    "/approvals",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const conversationId = typeof req.query.conversationId === "string" ? req.query.conversationId : undefined;
      res.json({
        approvals: agent
          .listPendingRequests(conversationId)
          .filter((r) => agent.getConversation(r.conversation_id)?.owner_id === ctxOf(req).session!.ownerId),
      });
    }),
  );

  router.post(
    "/approvals/:requestId/respond",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const decision = typeof req.body?.decision === "string" ? req.body.decision : "";
      if (!["accept", "acceptForSession", "decline", "cancel"].includes(decision)) {
        res.status(400).json({ error: "bad_decision", message: t().http.tasks.badDecision });
        return;
      }
      const result = agent.respondToRequest(param(req, "requestId"), decision, req.body?.extra);
      res.status(result.ok ? 200 : 409).json(result);
    }),
  );
}
