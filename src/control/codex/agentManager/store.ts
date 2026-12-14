import type { Db } from "../../db.js";
import type { Config } from "../../config.js";
import type { Logger } from "../../../common/logger.js";
import type { BridgeModel } from "../../bridgeModel.js";
import type { ClaudeCodeHarness } from "../../claudeCode.js";
import type { TabServerLike } from "../../browser/tabs.js";
import type { ActiveTurn, BrowserGateLike, CodexSessionLike, ConversationRow } from "./shared.js";

/**
 * What every collaborator of the agent manager shares: the database, the
 * configuration, the sandbox Codex and the optional harnesses, plus the little
 * state that truly is common: which turns hold a slot and which sessions are
 * being compacted. It decides nothing; the collaborators do.
 */
export class AgentStore {
  /** Conversation id -> the turn executing in it; one per conversation, at most `capacity` in all. */
  readonly activeTurns = new Map<string, ActiveTurn>();
  /** Conversations whose thread is being compacted; their queued turns wait. */
  readonly compacting = new Set<string>();
  readonly capacity: number;
  lastError: string | null = null;
  /** Starts a sandbox container stopped for idleness; absent while it is kept running. */
  sandboxGate: (() => Promise<void>) | null = null;
  constructor(
    readonly db: Db,
    readonly cfg: Config,
    readonly log: Logger,
    readonly codex: CodexSessionLike,
    /** Optional browser lifecycle gate; absent means no browser release management. */
    readonly browser: BrowserGateLike | null,
    /** Optional bridge model; absent means every turn runs on ChatGPT. */
    readonly bridge: BridgeModel | null,
    /** Optional Claude Code harness; absent means every turn runs on Codex. */
    readonly claudeCode: ClaudeCodeHarness | null,
    /** Tab-scoped browser tools: parallel tasks lock tabs, never the whole browser. */
    readonly tabs: TabServerLike | null,
  ) {
    this.capacity = Math.max(1, cfg.agent.maxConcurrentTurns);
  }

  getConversation(id: string): ConversationRow | null {
    return (this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined) ?? null;
  }

  /** Bring a sandbox stopped for idleness back before using it; immediate otherwise. */
  async ensureSandbox(): Promise<void> {
    await this.sandboxGate?.();
  }
}
