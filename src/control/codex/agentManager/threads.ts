import { isMember } from "../../auth/policy.js";
import { CHATGPT_PROVIDER_ID } from "../../bridgeModel.js";
import { CLAUDE_CODE_PROVIDER_ID } from "../../claudeCode.js";
import { withTabPolicy, type BrowserTask } from "../../browser/tabs.js";
import { readSoul } from "../../soul.js";
import { DECISION_POLICY } from "../../decision.js";
import { KB_POLICY } from "../../kb.js";
import { HA_POLICY } from "../../ha/ha.js";
import { PHONE_POLICY } from "../../phone/phone.js";
import { USER_BROWSER_POLICY } from "../../userBrowser/userBrowser.js";
import { MAC_SHELL_POLICY } from "../../mac/macShell.js";
import { IOS_POLICY } from "../../iosDevice.js";
import { ENV_POLICY } from "../../envs/policy.js";
import { EXPERIENCE_POLICY } from "../experience.js";
import { SCHEDULE_POLICY } from "../../scheduleTool.js";
import { TASK_KB_POLICY } from "../../taskKb/gateway.js";
import { IMAGE_POLICY } from "../../imageTool.js";
import { PRINTER_POLICY } from "../../printer/gateway.js";
import { TTS_POLICY } from "../../ttsTool.js";
import { OPS_POLICY } from "../../opsTool.js";
import { PRIOR_ANSWER_CHARS, PRIOR_CONTEXT_MAX_CHARS, PRIOR_REQUEST_CHARS, type ConversationRow } from "./shared.js";
import type { AgentStore } from "./store.js";
import type { TurnSettings } from "./settings.js";

/**
 * Which thread a turn runs in: the instructions it starts with, whether it
 * resumes, forks or starts fresh, and the earlier conversation a fresh thread
 * carries when a turn moves to the other harness.
 */
export class ThreadPlanner {
  constructor(
    private readonly store: AgentStore,
    private readonly settings: TurnSettings,
  ) {}

  /** The instructions and tab identity every execution thread runs with. */
  threadSettings(conversation: ConversationRow): {
    developerInstructions: string;
    browserTask: BrowserTask | undefined;
  } {
    const soul = readSoul(this.store.cfg).content;
    const withTabs = this.store.tabs ? withTabPolicy(soul) : soul;
    const policies = [
      EXPERIENCE_POLICY,
      this.store.cfg.decision ? DECISION_POLICY : "",
      this.store.cfg.schedule ? SCHEDULE_POLICY : "",
      this.store.cfg.taskKb ? TASK_KB_POLICY : "",
      this.store.cfg.image ? IMAGE_POLICY : "",
      this.store.cfg.tts ? TTS_POLICY : "",
      this.store.cfg.kb ? KB_POLICY : "",
      this.store.cfg.ha ? HA_POLICY : "",
      this.store.cfg.printer ? PRINTER_POLICY : "",
      this.store.cfg.ops ? OPS_POLICY : "",
      this.store.cfg.macNative ? PHONE_POLICY : "",
      this.store.cfg.macNative && this.store.tabs ? USER_BROWSER_POLICY : "",
      this.store.cfg.macNative ? MAC_SHELL_POLICY : "",
      this.store.cfg.ios ? IOS_POLICY : "",
      this.store.cfg.env ? ENV_POLICY : "",
    ].filter(Boolean);
    const developerInstructions = policies.length ? [withTabs.trimEnd(), ...policies].join("\n\n").trim() : withTabs;
    // Every execution thread gets tab tools under its conversation's identity,
    // which stays the same across its turns, resumes and forks.
    const browserTask = this.store.tabs ? { key: conversation.id, title: conversation.title } : undefined;
    return { developerInstructions, browserTask };
  }

  /** Gateway tool servers (pa_*) whose last start on this thread failed: Codex will not start them there again. */
  failedGatewayServers(conversationId: string, threadId: string): string[] {
    const latest = new Map<string, string>();
    const rows = this.store.db
      .prepare(
        "SELECT payload FROM events WHERE conversation_id = ? AND type = 'mcpServer/startupStatus/updated' ORDER BY id",
      )
      .all(conversationId) as Array<{ payload: string }>;
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload) as { threadId?: string; name?: string; status?: string };
        if (p.threadId === threadId && p.name?.startsWith("pa_") && p.status) latest.set(p.name, p.status);
      } catch {
        /* not a status we can read */
      }
    }
    return [...latest].filter(([, status]) => status === "failed").map(([name]) => name);
  }

  /**
   * Whether this thread's gateway tool servers began on the other side of the execution environments
   * (docs/EXEC-ENVS.md): without pa_env while the account has it now, or the reverse. A thread whose
   * servers were never recorded is left alone.
   */
  lacksEnvServer(conversationId: string, threadId: string): boolean {
    const names = new Set<string>();
    const rows = this.store.db
      .prepare(
        "SELECT payload FROM events WHERE conversation_id = ? AND type = 'mcpServer/startupStatus/updated' ORDER BY id",
      )
      .all(conversationId) as Array<{ payload: string }>;
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload) as { threadId?: string; name?: string };
        if (p.threadId === threadId && p.name?.startsWith("pa_")) names.add(p.name);
      } catch {
        /* not a status we can read */
      }
    }
    return names.size > 0 && names.has("pa_env") !== Boolean(this.store.cfg.env);
  }

  /** Which provider the next turn on `model` runs on, and whether it starts a fresh thread. */
  threadPlan(conversation: ConversationRow, model: string, turnId: string | null) {
    // The provider is decided by the model that will actually run: a Claude Code
    // model runs on that harness, a bridge model on its provider. A ChatGPT turn
    // never sends `modelProvider`, so that path stays byte-identical to before.
    const desiredProvider = this.store.claudeCode?.owns(model)
      ? CLAUDE_CODE_PROVIDER_ID
      : (this.store.bridge?.providerForModel(model) ?? CHATGPT_PROVIDER_ID);
    // A conversation with no recorded provider was created on ChatGPT.
    const currentProvider = conversation.model_provider ?? CHATGPT_PROVIDER_ID;
    // The selected harness runs every new turn, including a follow-up on a
    // conversation that started on the other one. A Codex thread and a Claude
    // Code session cannot be forked into each other, so the turn starts a fresh
    // session that carries the earlier requests and answers as background.
    const crossesHarness =
      Boolean(conversation.codex_thread_id) &&
      (desiredProvider === CLAUDE_CODE_PROVIDER_ID) !== (currentProvider === CLAUDE_CODE_PROVIDER_ID);
    // A thread whose last turn ran another model on the same provider also starts
    // fresh. Resuming carries that model's encrypted reasoning into the request,
    // and ChatGPT refused one such follow-up outright ("model 'gpt-6.1-sol' is not
    // enabled in rustponsesapi") for a thread last run on gpt-6-sol.
    const lastModel =
      conversation.codex_thread_id && desiredProvider === currentProvider
        ? ((
            this.store.db
              .prepare(
                "SELECT model FROM turns WHERE conversation_id = ? AND id <> ? AND codex_turn_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
              )
              .get(conversation.id, turnId ?? "") as { model: string | null } | undefined
          )?.model ?? null)
        : null;
    return {
      desiredProvider,
      currentProvider,
      startsFresh: crossesHarness || (lastModel !== null && lastModel !== model),
    };
  }

  /**
   * Turns whose full input a new turn on `frozenModel` will still have in its
   * thread: those since the thread started or last compacted, mid-turn or while
   * idle (a fork keeps the history). Empty when that turn would start a fresh
   * thread, which carries only the earlier requests and answers, and on Claude
   * Code, whose compactions are not recorded here.
   */
  turnsInThread(conversationId: string, frozenModel: string | null): Set<string> {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation?.codex_thread_id) return new Set();
    const policy = isMember(this.store.db, conversation.owner_id)
      ? this.settings.memberTurnSettings({ model: frozenModel })
      : null;
    const model = policy?.model ?? frozenModel ?? conversation.model ?? this.store.cfg.agent.defaultModel;
    const { desiredProvider, startsFresh } = this.threadPlan(conversation, model, null);
    if (startsFresh || desiredProvider === CLAUDE_CODE_PROVIDER_ID) return new Set();
    const boundary = this.store.db
      .prepare(
        `SELECT id, turn_id, type FROM events WHERE conversation_id = ?
         AND ((type = 'thread.started' AND payload NOT LIKE '%"forkedFrom"%') OR type = 'thread.compacted' OR (type = 'item/completed' AND payload LIKE '%"type":"contextCompaction"%'))
         ORDER BY id DESC LIMIT 1`,
      )
      .get(conversationId) as { id: number; turn_id: string | null; type: string } | undefined;
    if (!boundary) return new Set();
    const turns = new Set(
      (
        this.store.db
          .prepare("SELECT turn_id FROM events WHERE conversation_id = ? AND type = 'turn.started' AND id > ?")
          .all(conversationId, boundary.id) as Array<{ turn_id: string | null }>
      )
        .map((r) => r.turn_id)
        .filter((id): id is string => !!id),
    );
    // A thread starts inside its first turn, whose input is the thread's first message.
    if (boundary.type === "thread.started" && boundary.turn_id) turns.add(boundary.turn_id);
    // Only a turn Codex accepted ever put its input into the thread.
    const accepted = this.store.db.prepare("SELECT 1 FROM turns WHERE id = ? AND codex_turn_id IS NOT NULL");
    return new Set([...turns].filter((id) => accepted.get(id)));
  }

  /**
   * Earlier requests and final answers of a conversation, newest kept first
   * within a bounded budget, prepended when a turn moves to the other harness.
   * A task's turn carries the whole executor prompt; the person's request is
   * the task's own text. The oldest exchange that does not fit is cut short.
   */
  withPriorContext(conversationId: string, currentTurnId: string, text: string): string {
    const turns = this.store.db
      .prepare(
        `SELECT t.id, COALESCE(k.input_text, t.input_text) AS request FROM turns t LEFT JOIN tasks k ON k.turn_id = t.id
         WHERE t.conversation_id = ? AND t.id != ? AND t.status IN ('completed','failed','interrupted','unknown') ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(conversationId, currentTurnId) as Array<{ id: string; request: string }>;
    const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
    const entries: string[] = [];
    let budget = PRIOR_CONTEXT_MAX_CHARS;
    for (const t of turns.reverse()) {
      const answers = (
        this.store.db
          .prepare("SELECT payload FROM events WHERE turn_id = ? AND type = 'item/completed' ORDER BY id")
          .all(t.id) as Array<{ payload: string }>
      )
        .map((row) => (JSON.parse(row.payload) as { item?: { type?: string; text?: string } }).item)
        .filter((item) => item?.type === "agentMessage" && item.text?.trim());
      const entry = `User: ${clip(t.request.trim(), PRIOR_REQUEST_CHARS)}\nAssistant: ${clip(answers.at(-1)?.text?.trim() ?? "(no final reply)", PRIOR_ANSWER_CHARS)}`;
      entries.unshift(entry.length > budget ? `${entry.slice(0, budget)}…` : entry);
      budget -= entry.length;
      if (budget <= 0) break;
    }
    if (!entries.length) return text;
    return `[Background] This task was previously handled by another executor. Below is the earlier conversation (in chronological order), for your reference as you continue:\n\n${entries.join("\n\n")}\n\n[Current message]\n${text}`;
  }
}
