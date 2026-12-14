import { MEMBER_GPT_MODEL } from "../auth/policy.js";
import type { Config } from "../config.js";
import type { Logger } from "../../common/logger.js";
import type { BridgeModel } from "../bridgeModel.js";
import { JsonRpcTimeoutError, type JsonRpcPeer } from "./jsonrpc.js";
import { DispatchTimeoutError, type DispatchTimingSink } from "./dispatchTiming.js";
import { t } from "../i18n/index.js";

/** Whether Codex says the model service failed a turn (usage limit, rate limit, outage), not that the turn was too long for the model. */
export function modelServiceFailed(info: unknown): boolean {
  return (
    info != null &&
    !(typeof info === "string" ? info : (Object.keys(info as object)[0] ?? "")).startsWith("contextWindow")
  );
}

export type ThreadListener = (method: string, params: unknown) => void;

/** Maximum number of tombstoned auxiliary threads kept for late-event dropping. */
export const MAX_DISCARDED_THREADS = 64;

/**
 * The threads whose notifications stay out of the user's conversation: the auxiliary
 * runs below and a compaction in progress, routed by thread id.
 */
export class AuxThreads {
  /**
   * Auxiliary ephemeral threads (the dispatcher) and the listeners that own their
   * notifications. Routing by thread id keeps their events, approvals and deltas
   * completely out of the user's main conversation stream.
   */
  readonly subscribers = new Map<string, Set<ThreadListener>>();
  /**
   * Auxiliary threads whose run ended from our point of view (timeout / error)
   * but which may still emit late notifications. Their events are dropped — never
   * attributed to the active user conversation — until a real `turn/completed`
   * proves the run is over. Insertion order is used for bounded eviction.
   */
  readonly discarded = new Map<string, true>();

  has(threadId: string): boolean {
    return this.subscribers.has(threadId) || this.discarded.has(threadId);
  }

  /**
   * Keep dropping notifications for an auxiliary thread whose run we stopped
   * waiting on. A `turn/completed` is the only proof the run is over, at which
   * point the tombstone is released; the set is bounded so a thread that never
   * completes cannot leak memory.
   */
  discard(threadId: string): void {
    this.discarded.delete(threadId);
    this.discarded.set(threadId, true);
    while (this.discarded.size > MAX_DISCARDED_THREADS) {
      const oldest = this.discarded.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.discarded.delete(oldest);
    }
  }

  clear(): void {
    for (const subscribers of this.subscribers.values()) subscribers.clear();
    this.subscribers.clear();
    this.discarded.clear();
  }
}

export interface AuxiliaryRunsOptions {
  cfg: Config;
  log: Logger;
  bridge: BridgeModel | null;
  threads: AuxThreads;
  /** Start the app-server when none runs. */
  start: () => Promise<void>;
  /** The app-server connection now in use, if any. */
  peer: () => JsonRpcPeer | null;
  /** How long one dispatcher run may take. */
  planTimeoutMs: number;
  startTimeoutMs: number;
}

/**
 * One-shot runs on the sandbox app-server beside the user's conversation: the
 * dispatcher, task titles and the knowledge maintainer. Each gets its own ephemeral,
 * read-only thread whose notifications are routed to it alone.
 */
export class AuxiliaryRuns {
  #cfg: Config;
  #log: Logger;
  #bridge: BridgeModel | null;
  #threads: AuxThreads;
  #start: () => Promise<void>;
  #peer: () => JsonRpcPeer | null;
  #planTimeoutMs: number;
  #startTimeoutMs: number;
  /** Dispatcher, title and maintainer runs in progress, from before their thread exists. */
  #running = 0;

  constructor(opts: AuxiliaryRunsOptions) {
    this.#cfg = opts.cfg;
    this.#log = opts.log;
    this.#bridge = opts.bridge;
    this.#threads = opts.threads;
    this.#start = opts.start;
    this.#peer = opts.peer;
    this.#planTimeoutMs = opts.planTimeoutMs;
    this.#startTimeoutMs = opts.startTimeoutMs;
  }

  get running(): number {
    return this.#running;
  }

  /** Read-only main-agent planning; receives bounded metadata, never executes a task. */
  async planTask(
    prompt: string,
    developerInstructions?: string,
    model?: string,
    onTiming?: DispatchTimingSink,
  ): Promise<string | null> {
    const started = Date.now();
    // Dispatch is one short JSON answer: low effort on GPT-6.2 Sol (the owner's
    // default and every GPT member's; the member gateway lets a request ask for
    // less than high, never more) and on Luna. Other dispatch models keep high.
    const effort =
      (model ?? this.#cfg.agent.titleModel) === MEMBER_GPT_MODEL ||
      (!model && this.#cfg.agent.titleModel === "gpt-6-luna")
        ? "low"
        : "high";
    onTiming?.({ model: model ?? this.#cfg.agent.titleModel, effort, attempts: 1 });
    let result;
    let attempts = 1;
    try {
      try {
        result = await this.#text(prompt, effort, this.#planTimeoutMs, developerInstructions, model, onTiming);
      } catch (err) {
        // Only thread creation is safe to repeat: no turn has been sent. Never
        // replay turn/start or task execution after unknown delivery.
        if (!(err instanceof JsonRpcTimeoutError) || err.method !== "thread/start") throw err;
        this.#log.warn("dispatcher thread creation timed out; retrying once");
        onTiming?.({ attempts: ++attempts });
        result = await this.#text(prompt, effort, this.#planTimeoutMs, developerInstructions, model, onTiming);
      }
      // A model at capacity refuses the turn outright, and dispatch is read-only,
      // so answer once more: an owner on another model of their own login (Sol and
      // Luna stand in for each other), a member on their one assigned model (the
      // gateway serves no other).
      if (result.error && /at capacity/i.test(result.error)) {
        const ownModel = model
          ? undefined
          : this.#cfg.agent.titleModel === MEMBER_GPT_MODEL
            ? "gpt-6-luna"
            : MEMBER_GPT_MODEL;
        this.#log.warn("dispatcher model at capacity; retrying once", {
          model: model ?? this.#cfg.agent.titleModel,
          retryModel: ownModel ?? model ?? this.#cfg.agent.titleModel,
        });
        onTiming?.({ attempts: ++attempts, ...(ownModel ? { model: ownModel, effort: "low" } : {}) });
        result = await this.#text(
          prompt,
          ownModel ? "low" : effort,
          this.#planTimeoutMs,
          developerInstructions,
          model,
          onTiming,
          ownModel,
        );
      }
    } finally {
      onTiming?.({ classifierMs: Date.now() - started });
    }
    const { text, error, service, timedOut } = result;
    // A failure of the model service (usage limit, rate limit, outage) is only told as maintenance, as on a run;
    // another reported reason is shown on the task instead of a generic "try again".
    if (error && service) this.#log.warn("model service failed dispatch", { error: error.slice(0, 300) });
    if (error) throw new Error(service ? t().agent.turn.maintenance : t().agent.dispatch.failed(error));
    if (timedOut) throw new DispatchTimeoutError(Math.round(this.#planTimeoutMs / 1000));
    return text;
  }

  /** A short task title on Luna (the owner's own login) or a member's assigned model; null on any failure. */
  async titleTask(prompt: string, model?: string): Promise<string | null> {
    try {
      const { text, error, timedOut } = await this.#text(
        prompt,
        "low",
        30_000,
        undefined,
        model,
        undefined,
        model ? undefined : "gpt-6-luna",
      );
      return error || timedOut ? null : text;
    } catch (err) {
      this.#log.warn("title call failed", { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * One run of the account's knowledge maintainer (docs/TASK-KB.md): GPT-6.2 Sol at low
   * effort for every account (a member's through its gateway, the owner's on its own
   * login), in a read-only ephemeral thread that may read the sandbox and use the given
   * read-only tools. It answers with text; only the control plane's kernel writes.
   */
  async maintainKb(
    prompt: string,
    developerInstructions: string,
    opts: { member: boolean; servers: Record<string, unknown>; timeoutMs: number },
  ): Promise<{ text: string | null; error: string | null; timedOut?: boolean }> {
    return this.#text(
      prompt,
      "low",
      opts.timeoutMs,
      developerInstructions,
      opts.member ? MEMBER_GPT_MODEL : undefined,
      undefined,
      opts.member ? undefined : MEMBER_GPT_MODEL,
      opts.servers,
    );
  }

  /**
   * Run one throwaway, tool-free turn and return the assistant text.
   *
   * The thread is `ephemeral` (never persisted), `read-only` and `never`
   * approval, on a dedicated model, so it cannot touch the sandbox or the user's
   * conversation. Text is captured from live notifications because ephemeral
   * threads cannot be re-read afterwards (`thread/read` rejects `includeTurns`).
   */
  /** `ownModel` picks another model on the owner's own login; `requestedModel` goes through the gateway; `servers` are the only MCP servers the thread gets. */
  async #text(
    prompt: string,
    effort: string | null,
    timeoutMs: number,
    developerInstructions?: string,
    requestedModel?: string,
    onTiming?: DispatchTimingSink,
    ownModel?: string,
    servers: Record<string, unknown> = {},
  ): Promise<{ text: string | null; error: string | null; service?: boolean; timedOut?: boolean }> {
    this.#running += 1;
    try {
      return await this.#run(
        prompt,
        effort,
        timeoutMs,
        developerInstructions,
        requestedModel,
        onTiming,
        ownModel,
        servers,
      );
    } finally {
      this.#running -= 1;
    }
  }

  async #run(
    prompt: string,
    effort: string | null,
    timeoutMs: number,
    developerInstructions?: string,
    requestedModel?: string,
    onTiming?: DispatchTimingSink,
    ownModel?: string,
    servers: Record<string, unknown> = {},
  ): Promise<{ text: string | null; error: string | null; service?: boolean; timedOut?: boolean }> {
    const connectionStarted = Date.now();
    await this.#start();
    onTiming?.({ connectionMs: Date.now() - connectionStarted });
    const peer = this.#peer();
    if (!peer?.alive) return { text: null, error: null };
    const model = requestedModel ?? ownModel ?? this.#cfg.agent.titleModel;
    if (requestedModel && (this.#bridge?.providerForModel(model) ?? "openai") === "openai")
      throw new Error(t().agent.turn.serviceUnavailable);
    const modelProvider = requestedModel ? this.#bridge!.providerForModel(model) : undefined;
    const threadStarted = Date.now();
    const threadRes = (await peer.request(
      "thread/start",
      {
        ...(developerInstructions !== undefined ? { developerInstructions } : {}),
        ...(modelProvider ? { modelProvider } : {}),
        ephemeral: true,
        sandbox: "read-only",
        approvalPolicy: "never",
        model,
        cwd: this.#cfg.sandbox.containerWorkspaceDir,
        // Dispatch needs only supplied metadata. Do not initialize the legacy
        // shared browser MCP or load unrelated CLI memories during thread/start.
        config: {
          features: { memories: false },
          mcp_servers: {
            pa_browser: { enabled: false, url: "http://127.0.0.1:8080/mcp" },
            ...servers,
          },
        },
      },
      this.#startTimeoutMs,
    )) as { thread: { id: string } };
    onTiming?.({ threadStartMs: Date.now() - threadStarted });
    const threadId = threadRes.thread.id;

    const deltas: string[] = [];
    let finalText = "";
    let firstTextAt: number | null = null;
    let turnSubmittedAt: number | null = null;
    // Only a real `turn/completed {status:"completed"}` may produce a title.
    let turnStatus: string | null = null;
    let failure: string | null = null;
    let service = false;
    let timedOut = false;
    let startFailed = false;
    let startError: unknown = null;
    let turnId: string | null = null;
    let settled = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const settle = () => {
      if (settled) return;
      settled = true;
      resolveDone();
    };
    const listener = (method: string, params: unknown) => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "item/agentMessage/delta" && typeof p.delta === "string") {
        if (firstTextAt === null) {
          firstTextAt = Date.now();
          if (turnSubmittedAt !== null) onTiming?.({ firstTextMs: firstTextAt - turnSubmittedAt });
        }
        deltas.push(p.delta);
        return;
      }
      if (method === "item/completed") {
        const item = p.item as { type?: string; text?: string } | undefined;
        if (item?.type === "agentMessage" && typeof item.text === "string") finalText = item.text;
        return;
      }
      if (method === "turn/completed") {
        if (firstTextAt !== null) onTiming?.({ finishMs: Date.now() - firstTextAt });
        const turn = p.turn as
          | {
              status?: string;
              items?: Array<{ type?: string; text?: string }>;
              error?: { message?: unknown; codexErrorInfo?: unknown } | null;
            }
          | undefined;
        turnStatus = typeof turn?.status === "string" ? turn.status : "unknown";
        if (typeof turn?.error?.message === "string" && turn.error.message) failure = turn.error.message;
        service = modelServiceFailed(turn?.error?.codexErrorInfo);
        const message = (turn?.items ?? []).find((it) => it?.type === "agentMessage" && typeof it.text === "string");
        if (message?.text) finalText = message.text;
        settle();
      }
    };
    this.#threads.subscribers.set(threadId, new Set([listener]));
    const timer = setTimeout(() => {
      timedOut = true;
      settle();
    }, timeoutMs);
    timer.unref?.();
    // The start promise always settles the wait (success, failure or timeout) so
    // this method never outlives its configured budget waiting on the turn.
    turnSubmittedAt = Date.now();
    const startPromise = (
      peer.request(
        "turn/start",
        {
          threadId,
          input: [{ type: "text", text: prompt }],
          model,
          ...(effort ? { effort } : {}),
        },
        60_000,
      ) as Promise<{ turn?: { id?: string } }>
    ).then(
      (res) => {
        onTiming?.({ turnStartMs: Date.now() - turnSubmittedAt! });
        turnId = res?.turn?.id ?? null;
      },
      (err) => {
        startFailed = true;
        startError = err;
        settle();
      },
    );
    try {
      await done;
    } finally {
      clearTimeout(timer);
      this.#threads.subscribers.delete(threadId);
    }
    if (turnStatus === null) {
      // No completion notification: the run may still be going on the server, so
      // keep dropping its events instead of letting a late delta reach the main
      // conversation (the delta buffer is keyed by active conversation, not thread).
      this.#threads.discard(threadId);
      if (startFailed) {
        this.#log.warn("title turn failed", {
          error: startError instanceof Error ? startError.message : String(startError),
        });
      } else if (timedOut) {
        // Best effort: ask the server to stop so the tombstone is released soon.
        await this.#interruptTurn(threadId, startPromise, () => turnId);
      }
    }
    if (turnStatus !== "completed") return { text: null, error: failure, service, timedOut };
    return { text: finalText || deltas.join("") || null, error: null };
  }

  /** Stop a timed-out auxiliary turn without ever blocking on a dead session. */
  async #interruptTurn(threadId: string, startPromise: Promise<void>, turnId: () => string | null): Promise<void> {
    const peer = this.#peer();
    if (!peer?.alive) return;
    // The turn id may not have arrived yet; give it a short bounded window.
    await Promise.race([
      startPromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        t.unref?.();
      }),
    ]);
    const id = turnId();
    const current = this.#peer();
    if (!id || !current?.alive) return;
    try {
      // Best effort and short: the tombstone already blocks late events, so never
      // let a slow interrupt delay the next title task for long.
      await current.request("turn/interrupt", { threadId, turnId: id }, 5_000);
    } catch (err) {
      this.#log.warn("title interrupt failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
