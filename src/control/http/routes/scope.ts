import type { Request, Response } from "express";
import { Dictation } from "../../dictation.js";
import type { AppContext } from "../../context.js";
import type { TabRecord } from "../../browser/tabs.js";
import { DocumentError } from "../../documents/service.js";
import { t } from "../../i18n/index.js";
import { requireWorkspaceFilePath } from "../../documents/paths.js";
import { MAC_SHELL_TOOLS } from "../../mac/macShell.js";
import { ctxOf } from "./shared.js";
import { interpretShellResult, type ShellOutcome } from "./shell.js";

/**
 * What every route group of one API router shares: the app context, its most
 * used members, and the helpers more than one group calls. Built once per
 * router, so per-router state (rate buckets, registries) stays per router.
 */
export function createApiScope(context: AppContext) {
  const { cfg, sessions, tickets, limiter, agent, pa, container, hostTokens, db, log } = context;
  /** Record a product analytics event for the request's account (see src/control/analytics.ts). */
  const track = (req: Request, name: string, props?: Record<string, unknown>, userId?: string) =>
    context.analytics?.track(name, {
      userId: userId ?? ctxOf(req).session?.ownerId ?? null,
      platform: req.get("x-client-platform"),
      props,
    });
  const dictation = new Dictation(cfg, log);
  // The accounts the knowledge base is offered to (KbGateway): only their transcripts get its names.
  const kbReader = (user: { username: string; role: string } | null | undefined) =>
    Boolean(user && (user.role === "owner" || cfg.kbMcp.members.includes(user.username)));
  const MAC_SHELL_TOOL_NAMES = new Set(MAC_SHELL_TOOLS.map((tool) => tool.name));
  // A task card shows the phone while it is the device its agent used last: an execution
  // conversation carries on across related tasks, and once the agent is back in a browser
  // (or the Mac's Chrome), a wait is about that browser, not the phone.
  const usedPhone = (conversationId: string): boolean => {
    if (!context.phone) return false;
    const calls = db
      .prepare(
        `SELECT payload FROM events WHERE conversation_id=? AND type='item/started' AND (payload LIKE '%"server":"pa_phone"%' OR payload LIKE '%"server":"pa_tabs"%' OR payload LIKE '%"server":"pa_mac_native"%') ORDER BY id DESC`,
      )
      .iterate(conversationId) as Iterable<{ payload: string }>;
    for (const { payload } of calls) {
      const item = (JSON.parse(payload) as { item?: { server?: string; tool?: string } }).item;
      // pa_phone: tasks from before the Mac's tools were one server.
      if (item?.server === "pa_phone" || item?.tool?.startsWith("mobile_")) return true;
      // The Mac's terminal is neither a phone nor a browser.
      if (item?.server === "pa_mac_native" && MAC_SHELL_TOOL_NAMES.has(item.tool ?? "")) continue;
      return false;
    }
    return false;
  };
  // A sign-in the vault is doing by itself is not asked of the person: its tab shows as the agent's, working.
  const personal = <T extends TabRecord>(tab: T): T =>
    tab.request && context.vaultSigningIn?.(tab) ? { ...tab, request: null } : tab;
  // One read of the tab record shows, per task, whether it has tabs, is waiting for
  // the person in the browser, or is being driven by the person right now.
  // A task feed must not wait on a slow sandbox: past two seconds it shows tasks without browser state.
  const browserState = async (userId: string) => {
    const tabs = (
      context.tabs
        ? await Promise.race([
            context.tabs.list().catch(() => []),
            new Promise<[]>((r) => setTimeout(() => r([]), 2000).unref()),
          ])
        : []
    ).map(personal);
    const byKey = new Map<string, typeof tabs>();
    for (const tab of tabs) byKey.set(tab.key, [...(byKey.get(tab.key) ?? []), tab]);
    const asking = [...byKey].filter(([, own]) => own.some((t) => t.request && t.holder === "ai")).map(([key]) => key);
    const decorate = <T extends { mergedInto?: string | null; conversationId: string }>(found: T) => {
      const phoned = !found.mergedInto && usedPhone(found.conversationId) ? { ...found, phone: true } : found;
      // The page it works in on the AI's Chrome on the user's Mac, if any (UserBrowserGateway).
      const userBrowser = phoned.mergedInto ? null : context.userBrowser?.view(userId, phoned.conversationId);
      const task = userBrowser ? { ...phoned, userBrowser } : phoned;
      const own = task.mergedInto ? undefined : byKey.get(task.conversationId);
      if (!own?.length) {
        // Its tab is closed now: the page it last showed stays on the card, to be opened again.
        const last = task.mergedInto ? null : context.tabs?.lastPage?.(task.conversationId);
        return last ? { ...task, browser: { tabs: 0, request: null, human: false, last } } : task;
      }
      const requested = own.find((t) => t.request && t.holder === "ai");
      return {
        ...task,
        browser: {
          tabs: own.length,
          request: requested?.request?.reason ?? null,
          human: own.some((t) => t.holder === "human"),
        },
      };
    };
    return { asking, decorate };
  };
  const sandboxFetch = async (pathname: string, init: RequestInit = {}, timeoutMs = 60_000) => {
    return await container.fetch(pathname, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /**
   * Run a command in the sandbox and wait (bounded) for a final result. Never
   * reports success while the process is still running or when the exit code is
   * non-zero.
   */
  const runSandboxCommand = async (command: string, timeoutMs = cfg.sandbox.fileOpTimeoutMs): Promise<ShellOutcome> => {
    const res = await sandboxFetch("/v1/shell/exec", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command, exec_dir: "/home/gem" }),
    });
    const payload = (await res.json()) as { data?: { session_id?: string } };
    const sessionId = String(payload?.data?.session_id ?? "");
    let outcome = interpretShellResult(payload);
    const deadline = Date.now() + timeoutMs;
    while (!outcome.ok && outcome.status === "running" && sessionId && Date.now() < deadline) {
      await sleep(400);
      const view = await sandboxFetch("/v1/shell/view", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: sessionId }),
      });
      const viewJson = (await view.json()) as { success?: boolean; data?: Record<string, unknown> };
      if (viewJson.success && viewJson.data) outcome = interpretShellResult({ success: true, data: viewJson.data });
      else break;
    }
    return outcome;
  };
  /** Confirm the sandbox's view of a path: exists + isDirectory, or absent. */
  const statSandboxPath = async (target: string): Promise<{ exists: boolean; isDirectory: boolean }> => {
    const res = await sandboxFetch("/v1/file/list", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: target }),
    });
    const json = (await res.json()) as { success?: boolean; data?: Record<string, unknown> | null };
    if (!json.success || !json.data) return { exists: false, isDirectory: false };
    return { exists: true, isDirectory: true };
  };
  /**
   * Every document path is validated twice: lexically here (absolute, inside the
   * workspace root, no traversal/control characters/`-` segments) and again
   * inside the container via `realpath`, so a symlink that points outside the
   * workspace is refused even when the lexical path looked valid.
   */
  const checkedDocumentPath = (input: string): string => {
    const checked = requireWorkspaceFilePath(input, cfg.sandbox.containerWorkspaceDir);
    if (!checked.ok) throw new DocumentError("outside_workspace", checked.message, 400);
    return checked.path;
  };
  const documentHandler =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err instanceof DocumentError) {
          res.status(err.status).json({ error: err.code, message: err.message });
          return;
        }
        log.error("document endpoint failed", {
          url: req.url,
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(502).json({ error: "document_failed", message: t().http.files.documentsUnavailable });
      }
    };
  return {
    context,
    cfg,
    sessions,
    tickets,
    limiter,
    agent,
    pa,
    container,
    hostTokens,
    db,
    log,
    track,
    dictation,
    kbReader,
    personal,
    browserState,
    sandboxFetch,
    runSandboxCommand,
    statSandboxPath,
    checkedDocumentPath,
    documentHandler,
  };
}

export type ApiScope = ReturnType<typeof createApiScope>;
