import type { Request, Router } from "express";
import { pathToFileURL } from "node:url";
import { parseHttpUrl } from "../../pa/client.js";
import { PERSON_KEY } from "../../browser/tabs.js";
import { vaultLogin, VaultError } from "../../vault.js";
import { t } from "../../i18n/index.js";
import type { BrowserStatusView } from "../../browser/service.js";
import { asyncHandler, ctxOf, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/**
 * Public, secret-free view of the browser lifecycle for the control-plane UI.
 *
 * It deliberately exposes only counts, a state label in the request's language and an idle
 * deadline: the snapshot path, page URLs, cookies and storage values never leave
 * the server, and the raw container message is replaced by a fixed sentence
 * keyed on the stable error code.
 */
function browserStatusPayload(status: BrowserStatusView): Record<string, unknown> {
  const idleRemainingMs = status.idleDeadline === null ? null : Math.max(0, status.idleDeadline - Date.now());
  return {
    enabled: status.enabled,
    resident: status.resident,
    state: status.state,
    stateLabel: browserStateLabel(status.state),
    idleDeadline: status.idleDeadline,
    idleRemainingMs,
    idleMinutes: idleRemainingMs === null ? null : Math.ceil(idleRemainingMs / 60_000),
    since: status.since,
    epoch: status.epoch,
    leases: status.leases,
    viewers: status.viewerCount,
    holds: status.leases.holds,
    pins: status.pins ?? [],
    held: status.leases.turns + status.leases.calls + status.leases.viewers + status.leases.holds > 0,
    browserRunning: status.browserRunning,
    snapshotAt: status.snapshotAt,
    restoredSnapshotAt: status.restoredSnapshotAt ?? null,
    restorePending: status.restorePending ?? false,
    lastError: status.lastError,
    lastErrorCode: status.lastErrorCode,
    lastSnapshotWarnings: status.lastSnapshotWarnings,
    unrestoredTabCount: status.unrestoredTabCount,
  };
}

/** The state label shown in the browser panel, in the request's language; never a machine identifier. */
export function browserStateLabel(state: string): string {
  const labels: Record<string, string> = t().http.browser.states;
  return Object.hasOwn(labels, state) ? labels[state]! : state;
}

/** Task and personal browser tabs, the Mac's browser and terminal, and the sandbox browser lifecycle. */
export function mountBrowserRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, pa, db, log, track, personal, checkedDocumentPath, documentHandler } = scope;
  // A task's browser tabs: what its agent is doing there, and the person taking over or handing back.
  const taskBrowserKey = (req: Request): string | null => {
    const id = param(req, "id");
    return context.tasks.belongsTo(id, ctxOf(req).session!.ownerId) ? context.tasks.browserKey(id) : null;
  };
  // The person handed back a page they had taken over: a task that ended its turn waiting for them carries on.
  // Only here, where the person does it: a reply hands pages back too (handBackToAgent), and carries the task on itself.
  const continueAfterHandBack = (req: Request, url: string | null) => {
    try {
      if (context.tasks.continueAfterHandBack(param(req, "id"), ctxOf(req).session!.ownerId, url))
        track(req, "browser_handback_continue");
    } catch (err) {
      log.warn("hand-back did not continue the task", { error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.get(
    "/tasks/:id/browser",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const key = taskBrowserKey(req);
      if (!key) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ tabs: context.tabs ? (await context.tabs.list(key)).map(personal) : [] });
    }),
  );
  router.get(
    "/tasks/:id/browser/screenshot",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const key = taskBrowserKey(req);
      const shot = key && context.tabs ? await context.tabs.screenshot(key, String(req.query.tab ?? "")) : null;
      if (!shot) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.type(shot.mimeType).send(Buffer.from(shot.data, "base64"));
    }),
  );
  // The page a task's browser last showed, after its tab was closed: its picture, and opening it again.
  router.get("/tasks/:id/browser/last-shot", requireKind("primary"), requireSession, (req, res) => {
    const key = taskBrowserKey(req);
    const shot = key ? context.tabs?.lastShot?.(key) : null;
    if (!shot) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.setHeader("Cache-Control", "private, max-age=60");
    res.type("image/jpeg").send(shot);
  });
  router.post(
    "/tasks/:id/browser/reopen",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const key = taskBrowserKey(req);
      const last = key ? context.tabs?.lastPage?.(key) : null;
      if (!key || !last || !context.tabs?.reopen) {
        res.status(404).json({ error: "not_found", message: t().http.browser.noReopen });
        return;
      }
      // A task's page is often closed because the browser was released for idleness: bring it back first
      // (as for a link the person opens), or the tab server finds no Chromium to open the page in.
      const started = Date.now();
      try {
        await context.browser.wake();
      } catch (err) {
        log.warn("task page reopen: browser wake failed", { wakeMs: Date.now() - started });
        res.status(503).json({
          error: "browser_wake_failed",
          message: err instanceof Error ? err.message : t().http.browser.wakeFailedRetry,
        });
        return;
      }
      const wakeMs = Date.now() - started;
      // Only the page the task itself was on: the address is never taken from the request.
      const out = await context.tabs.reopen(key, last.url, last.title);
      // A person waits on this button: where the time went is what a slow reopen is diagnosed from.
      log.info("task page reopened", { status: out.status, wakeMs, openMs: Date.now() - started - wakeMs });
      res.status(out.status).json(out.body);
    }),
  );
  // A phone cannot raise its keyboard inside the remote browser view, so its native
  // input bar types into the tab the person took over through here.
  const heldTab = (req: Request): { tab?: string } =>
    typeof req.body?.tab === "string" && req.body.tab ? { tab: req.body.tab } : {};
  const personInput = (req: Request): { text?: string; key?: string } | null => {
    const text = typeof req.body?.text === "string" ? req.body.text : undefined;
    const key = typeof req.body?.key === "string" ? req.body.key : undefined;
    return text || key ? { ...(text ? { text } : {}), ...(key ? { key } : {}) } : null;
  };
  router.post(
    "/browser/input",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (!context.tabs) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const input = personInput(req);
      if (!input) {
        res.status(400).json({ error: "empty_input" });
        return;
      }
      const out = await context.tabs.input(input);
      res.status(out.status).json(out.body);
    }),
  );
  // The person's own tabs (links opened from a reply): only ever the "person" key.
  const personTab = (req: Request): string => String((req.method === "GET" ? req.query.tab : req.body?.tab) ?? "");
  router.get(
    "/browser/person/screenshot",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const shot = context.tabs ? await context.tabs.screenshot(PERSON_KEY, personTab(req)) : null;
      if (!shot) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.type(shot.mimeType).send(Buffer.from(shot.data, "base64"));
    }),
  );
  router.post(
    "/browser/person/input",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (!context.tabs) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const input = personInput(req);
      if (!input) {
        res.status(400).json({ error: "empty_input" });
        return;
      }
      const out = await context.tabs.input({ ...input, task: PERSON_KEY, tab: personTab(req) });
      res.status(out.status).json(out.body);
    }),
  );
  router.post(
    "/browser/person/pointer",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (!context.tabs) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const action = req.body?.action;
      if (action !== "click" && action !== "scroll" && action !== "back" && action !== "focus") {
        res.status(400).json({ error: "bad_action" });
        return;
      }
      const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
      const out = await context.tabs.pointer({
        task: PERSON_KEY,
        tab: personTab(req),
        action,
        x: num(req.body?.x),
        y: num(req.body?.y),
        dy: num(req.body?.dy),
      });
      res.status(out.status).json(out.body);
    }),
  );
  // The person's overview of every page open in their browser: which, a preview of each, and switching to one.
  router.get(
    "/browser/overview",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      const pages = context.tabs?.overview ? await context.tabs.overview() : null;
      if (!pages) {
        res.status(503).json({ error: "unavailable", message: t().http.browser.unavailable });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ pages });
    }),
  );
  router.get(
    "/browser/overview/shot",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const shot = context.tabs?.overviewShot ? await context.tabs.overviewShot(String(req.query.target ?? "")) : null;
      if (!shot) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.type(shot.mimeType).send(Buffer.from(shot.data, "base64"));
    }),
  );
  router.post(
    "/browser/overview/front",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (!context.tabs?.front) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const out = await context.tabs.front(String((req.body as { target?: unknown } | undefined)?.target ?? ""));
      res.status(out.status).json(out.body);
    }),
  );
  router.post(
    "/browser/overview/close",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (!context.tabs?.closePage) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const out = await context.tabs.closePage(String((req.body as { target?: unknown } | undefined)?.target ?? ""));
      res.status(out.status).json(out.body);
    }),
  );
  router.post(
    "/browser/person/close",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (!context.tabs) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const out = await context.tabs.close(personTab(req));
      res.status(out.status).json(out.body);
    }),
  );
  router.post(
    "/tasks/:id/browser/input",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const task = taskBrowserKey(req);
      if (!task || !context.tabs) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const input = personInput(req);
      if (!input) {
        res.status(400).json({ error: "empty_input" });
        return;
      }
      const out = await context.tabs.input({ ...input, task, ...heldTab(req) });
      res.status(out.status).json(out.body);
    }),
  );
  router.post(
    "/tasks/:id/browser/pointer",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const task = taskBrowserKey(req);
      if (!task || !context.tabs) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const action = req.body?.action;
      if (action !== "click" && action !== "scroll" && action !== "back" && action !== "focus") {
        res.status(400).json({ error: "bad_action" });
        return;
      }
      const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
      const out = await context.tabs.pointer({
        task,
        ...heldTab(req),
        action,
        x: num(req.body?.x),
        y: num(req.body?.y),
        dy: num(req.body?.dy),
      });
      res.status(out.status).json(out.body);
    }),
  );
  router.post(
    "/tasks/:id/browser/control",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const key = taskBrowserKey(req);
      const action = req.body?.action;
      if (!key || !context.tabs) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      if (action !== "take" && action !== "release") {
        res.status(400).json({ error: "bad_action" });
        return;
      }
      const held = action === "release" ? (await context.tabs.list(key)).filter((t) => t.holder === "human") : [];
      let tab = await context.tabs.control(key, String(req.body?.tab ?? ""), action);
      // The card may still show a tab the agent has since replaced, or memory closed. Handing back
      // means every tab of this task the person holds, so the agent never waits on one that is gone.
      if (!tab && action === "release") {
        const own = await context.tabs.list(key);
        for (const held of own.filter((t) => t.holder === "human"))
          tab = (await context.tabs.control(key, held.id, "release")) ?? tab;
        tab ??= own.find((t) => t.request) ?? own[0] ?? null;
      }
      if (!tab) {
        res.status(404).json({ error: "tab_not_found", message: t().http.browser.tabGone });
        return;
      }
      track(req, action === "take" ? "browser_takeover" : "browser_handback");
      if (held.length) continueAfterHandBack(req, (held.find((t) => t.id === tab!.id) ?? held[0]!).url);
      res.json({ tab });
    }),
  );
  // A task's page on the AI's Chrome on the user's Mac (UserBrowserGateway): its picture, and the person taking it over or handing it back.
  router.get(
    "/tasks/:id/user-browser/screenshot",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const key = taskBrowserKey(req);
      const shot =
        key && context.userBrowser ? await context.userBrowser.screenshot(ctxOf(req).session!.ownerId, key) : null;
      if (!shot) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.type(shot.type).send(shot.body);
    }),
  );
  router.post(
    "/tasks/:id/user-browser/control",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const key = taskBrowserKey(req);
      const action = req.body?.action;
      if (action !== "take" && action !== "release") {
        res.status(400).json({ error: "bad_action" });
        return;
      }
      const held =
        key && action === "release"
          ? context.userBrowser?.view(ctxOf(req).session!.ownerId, key)?.holder === "human"
          : false;
      const view =
        key && context.userBrowser ? await context.userBrowser.control(ctxOf(req).session!.ownerId, key, action) : null;
      if (!view) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      track(req, action === "take" ? "user_browser_takeover" : "user_browser_handback");
      if (held) continueAfterHandBack(req, view.url || null);
      res.json({ userBrowser: view });
    }),
  );
  // The workspace's Mac Terminal: whether the terminal on the account's Mac is on (only the app on that Mac switches it).
  router.get(
    "/mac-shell/status",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json(context.macShell ? await context.macShell.status(ctxOf(req).session!.ownerId) : { state: "unlinked" });
    }),
  );
  // The workspace's Mac browser: every page of the AI's Chrome on the account's Mac, and pages the person opens there themselves.
  router.get(
    "/user-browser/pages",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (!context.userBrowser) {
        res.json({ state: "unlinked", pages: [] });
        return;
      }
      const { state, pages } = await context.userBrowser.macPages(ctxOf(req).session!.ownerId);
      const taskOf = db.prepare(
        `SELECT id, title FROM tasks WHERE COALESCE(execution_conversation_id, conversation_id)=? ORDER BY created_at DESC LIMIT 1`,
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({
        state,
        pages: pages.map(({ taskKey, ...page }) => {
          const task = taskKey ? (taskOf.get(taskKey) as { id: string; title: string } | undefined) : undefined;
          return { ...page, task: task ? { id: task.id, title: task.title } : null };
        }),
      });
    }),
  );
  router.post(
    "/user-browser/pages",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const url = String(req.body?.url ?? "").trim();
      if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 2000) {
        res.status(400).json({ error: "bad_url", message: t().http.browser.badUrl });
        return;
      }
      if (!context.userBrowser) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      try {
        res.json({ page: await context.userBrowser.openMacPage(ctxOf(req).session!.ownerId, url) });
      } catch (err) {
        res.status(502).json({ error: "unavailable", message: err instanceof Error ? err.message : String(err) });
      }
    }),
  );
  router.delete(
    "/user-browser/pages/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const id = Number(param(req, "id"));
      if (!context.userBrowser || !Number.isInteger(id) || id <= 0) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      try {
        if (!(await context.userBrowser.closeMacPage(ctxOf(req).session!.ownerId, id))) {
          res.status(409).json({ error: "in_use", message: t().http.browser.pageInUse });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(502).json({ error: "unavailable", message: err instanceof Error ? err.message : String(err) });
      }
    }),
  );
  // The person answers a task's sign-in request from the vault: a saved account, or one typed here
  // (saved unless they say not to). The account goes into the page; the response only says what happened.
  router.post(
    "/tasks/:id/browser/login",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const key = taskBrowserKey(req);
      const tab =
        key && context.tabs
          ? (await context.tabs.list(key)).find((t) => t.id === String(req.body?.tab ?? ""))
          : undefined;
      if (!tab || ctxOf(req).session!.ownerId !== (cfg.runtimeUserId ?? "owner_1")) {
        res.status(404).json({ error: "tab_not_found", message: t().http.browser.tabGone });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      try {
        const out = await vaultLogin(context, tab, {
          entryId: req.body?.entryId,
          username: req.body?.username,
          password: req.body?.password,
          save: req.body?.save,
          method: req.body?.method,
        });
        if (out.ok) res.json({ result: out.result, ...(out.error ? { error: out.error } : {}) });
        else res.status(out.status).json({ error: out.error, message: out.message });
      } catch (err) {
        if (!(err instanceof VaultError)) throw err;
        res.status(err.status).json({ error: err.code, message: err.message });
      }
    }),
  );

  /**
   * Open a link in a new tab of the sandbox's real Chromium. Narrow by design:
   * the body only carries a URL, the URL must be http/https without credentials,
   * and this endpoint can never drive any other sandbox API or a host browser.
   */
  router.post(
    "/browser/tabs",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = parseHttpUrl(typeof req.body?.url === "string" ? req.body.url : "");
      if (!checked.ok) {
        res.status(400).json({ error: "bad_url", message: checked.message });
        return;
      }
      // An idle browser may have been released: bring it back before opening anything.
      // Failures answer 503 with the reason (a 502 is replaced by the edge's own page).
      try {
        await context.browser.wake();
      } catch (err) {
        res.status(503).json({
          error: "browser_wake_failed",
          message: err instanceof Error ? err.message : t().http.browser.wakeFailedRetry,
        });
        return;
      }
      // A link the person opens gets a tab of their own, operated from the console
      // like a taken-over task tab; without the tab server it is a plain browser tab.
      if (context.tabs) {
        const opened = await context.tabs.open(checked.url);
        if (opened.status === 200 && opened.body.tab) {
          res.json({ ok: true, message: t().http.browser.opened, data: null, tab: opened.body.tab });
          return;
        }
      }
      const result = await pa.createBrowserTab(checked.url);
      if (!result.ok) {
        res.status(503).json({ error: "browser_tab_failed", message: t().http.browser.openFailed(result.message) });
        return;
      }
      res.json({ ok: true, message: result.message, data: result.data ?? null });
    }),
  );

  /**
   * Open a workspace HTML page in a tab of the person's own in the sandbox
   * Chromium, shown in the console like an opened link. A page too large for
   * the inline preview, or one that loads its own images, styles and scripts,
   * renders there in full. The file stays inside the sandbox: only its resolved
   * path inside the workspace becomes a file:// address there.
   */
  router.post(
    "/browser/files",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.body?.path ?? ""));
      if (!/\.(html?|xhtml)$/i.test(target)) {
        res.status(415).json({ error: "unsupported", message: t().http.browser.htmlOnly });
        return;
      }
      const stat = await context.documents.stat(target);
      if (!stat.exists || !stat.isFile) {
        res.status(404).json({ error: "not_found", message: t().http.files.notFound });
        return;
      }
      if (!context.tabs) {
        res.status(503).json({ error: "browser_unavailable", message: t().http.browser.sandboxBrowserUnavailable });
        return;
      }
      try {
        await context.browser.wake();
      } catch (err) {
        res.status(503).json({
          error: "browser_wake_failed",
          message: err instanceof Error ? err.message : t().http.browser.wakeFailedRetry,
        });
        return;
      }
      const opened = await context.tabs.open(pathToFileURL(stat.realPath).href);
      if (opened.status !== 200 || !opened.body.tab) {
        res.status(503).json({ error: "browser_tab_failed", message: t().http.browser.openPageFailed });
        return;
      }
      res.json({ ok: true, tab: opened.body.tab });
    }),
  );

  // ------------------------------------------------- browser lifecycle API

  /**
   * Read-only browser lifecycle status. Deliberately in-memory and never waking:
   * a status poll must not keep the browser alive or extend its idle deadline, so
   * the UI can show a countdown that is still allowed to reach zero.
   */
  router.get(
    "/browser/status",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      res.json({ status: browserStatusPayload(context.browser.status()) });
    }),
  );

  /**
   * A visible browser/desktop panel heartbeats here. The lease is bound to the
   * session, so a logout can drop it, and to a per-window generation, so a
   * heartbeat that was already in flight when the panel hid cannot resurrect a
   * cancelled lease.
   */
  router.post(
    "/browser/viewer/heartbeat",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const id = typeof req.body?.id === "string" ? req.body.id.trim() : "";
      if (!id || id.length > 128) {
        res.status(400).json({ error: "bad_viewer_id", message: t().http.browser.badViewer });
        return;
      }
      const generation = Number.isFinite(Number(req.body?.generation)) ? Math.trunc(Number(req.body.generation)) : 0;
      const lease = context.browser.touchViewer(id, ctx.session!.id, generation);
      if (!lease) {
        // The panel's incarnation was already released; it must remount rather
        // than assume it still holds the browser awake.
        res.status(409).json({ error: "stale_viewer", message: t().http.browser.staleViewer });
        return;
      }
      res.json({ ok: true, generation: lease.generation, status: browserStatusPayload(context.browser.status()) });
    }),
  );

  /** Explicit release when a panel hides, closes or switches away. */
  router.post(
    "/browser/viewer/release",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const id = typeof req.body?.id === "string" ? req.body.id.trim() : "";
      // The generation is optional for backward compatibility, but when present a
      // late release from an old incarnation can no longer drop a newer panel.
      const generation = Number.isFinite(Number(req.body?.generation))
        ? Math.trunc(Number(req.body.generation))
        : undefined;
      if (id) context.browser.releaseViewer(id, generation, ctx.session!.id);
      res.json({ ok: true, status: browserStatusPayload(context.browser.status()) });
    }),
  );

  /** Keep-alive pin: protects the browser for work the control plane cannot see. */
  router.post(
    "/browser/pin",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      // `ui: true` (or no note at all) is the browser panel's own keep-awake
      // switch: it is identified by a fixed note, idempotent, and rebuildable
      // from `status().pins`, so a reload can always release it. A caller that
      // passes its own note (a script, an operator) keeps today's behaviour.
      const ttlMs = Number(req.body?.ttlMs);
      const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.trunc(ttlMs) : undefined;
      const raw = typeof req.body?.note === "string" ? req.body.note.trim() : "";
      const pin =
        req.body?.ui === true
          ? context.browser.pinUiKeepAlive()
          : context.browser.pin(
              (raw || t().http.browser.manualPin).slice(0, 120),
              Math.min(ttl ?? cfg.browser.keepAliveMs, cfg.browser.keepAliveMs),
            );
      res.json({
        ok: true,
        pin: { id: pin.id, note: pin.note, expiresAt: Number.isFinite(pin.expiresAt) ? pin.expiresAt : null },
        status: browserStatusPayload(context.browser.status()),
      });
    }),
  );

  router.post(
    "/browser/pin/release",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const id = typeof req.body?.id === "string" ? req.body.id.trim() : "";
      if (id) context.browser.unpin(id);
      // A panel that lost its pin id (reload, second window) releases by the fixed
      // UI note instead; a note-carrying request never touches other pins.
      if (req.body?.ui === true) context.browser.unpinUiKeepAlive();
      res.json({ ok: true, status: browserStatusPayload(context.browser.status()) });
    }),
  );

  /** Explicit wake/retry, used when an automatic restore failed. */
  router.post(
    "/browser/wake",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      try {
        await context.browser.wake();
        res.json({ ok: true, status: browserStatusPayload(context.browser.status()) });
      } catch (err) {
        // The lifecycle always throws a fixed, secret-free sentence, but the
        // code is what the UI keys its retry text on.
        const message = err instanceof Error ? err.message : t().http.browser.wakeFailed;
        res
          .status(502)
          .json({ error: "browser_wake_failed", message, status: browserStatusPayload(context.browser.status()) });
      }
    }),
  );
}
