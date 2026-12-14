import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserTask } from "../browser/tabs.js";
import type { Config } from "../config.js";
import type { Logger } from "../../common/logger.js";
import type { SandboxContainer } from "../sandbox/container.js";
import type { BridgeModel } from "../bridgeModel.js";
import { JsonRpcPeer } from "./jsonrpc.js";
import type { DispatchTimingSink } from "./dispatchTiming.js";
import type { HostTokenSource } from "./hostTokens.js";
import type { UsageLedger } from "../usage.js";
import { AuxThreads, AuxiliaryRuns, MAX_DISCARDED_THREADS } from "./auxiliaryRuns.js";
import { executionThreadConfig } from "./executionConfig.js";

export { modelServiceFailed } from "./auxiliaryRuns.js";

/** After the connection to a bridged Codex breaks, how long to keep joining it again (sandboxd may be restarting). */
const REJOIN_FOR_MS = 60_000;
const REJOIN_EVERY_MS = 1_000;

export interface SandboxAccount {
  email: string | null;
  planType: string | null;
  type: string;
}

export interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort: string | null;
  inputModalities: string[];
  /**
   * Provider this model must run on. Absent means Codex's own ChatGPT provider;
   * the bridge model is the only entry that carries another one.
   */
  modelProvider?: string;
}

export type ServerRequestResolver = (result: unknown) => void;

/** What the app-server bridge says first on every attachment (appServerBridge.ts). */
interface BridgeHello {
  key: string;
  fresh: boolean;
  gap: boolean;
}

/**
 * One long-lived `codex app-server` process inside the sandbox, driven over
 * `docker exec -i` stdio. The sandbox owns execution; the Mac only supplies
 * ChatGPT access tokens through the host's official managed refresh.
 */
export class SandboxCodexSession {
  #cfg: Config;
  #log: Logger;
  #container: SandboxContainer;
  #hostTokens: HostTokenSource;
  #bridge: BridgeModel | null;
  #peer: JsonRpcPeer | null = null;
  #starting: Promise<void> | null = null;
  #pendingRequests = new Map<string, ServerRequestResolver>();
  #onNotification: ((method: string, params: unknown) => void) | null = null;
  #onServerRequest: ((id: string, method: string, params: unknown) => void) | null = null;
  #onClosed: ((reason: string) => void) | null = null;
  /** Threads whose notifications go to their own listener, never to the user's conversation. */
  #threads = new AuxThreads();
  /** Maximum number of tombstoned auxiliary threads kept for late-event dropping. */
  static readonly MAX_DISCARDED_THREADS = MAX_DISCARDED_THREADS;
  #account: SandboxAccount | null = null;
  #lastError: string | null = null;
  #retired: JsonRpcPeer | null = null;
  /** Dispatcher, title and maintainer runs. */
  #aux: AuxiliaryRuns;
  #onHello: ((hello: BridgeHello) => void) | null = null;
  #reattached = false;
  #stale = false;

  constructor(
    cfg: Config,
    log: Logger,
    container: SandboxContainer,
    hostTokens: HostTokenSource,
    bridge: BridgeModel | null = null,
    /** How long one dispatcher run may take. */
    private readonly planTimeoutMs = 90_000,
    private readonly usage?: UsageLedger,
    private readonly auxiliaryStartTimeoutMs = 60_000,
  ) {
    this.#cfg = cfg;
    this.#log = log.child("sandbox-codex");
    this.#container = container;
    this.#hostTokens = hostTokens;
    this.#bridge = bridge;
    this.#aux = new AuxiliaryRuns({
      cfg,
      log: this.#log,
      bridge,
      threads: this.#threads,
      start: () => this.start(),
      peer: () => this.#peer,
      planTimeoutMs,
      startTimeoutMs: auxiliaryStartTimeoutMs,
    });
  }

  get ready(): boolean {
    return this.#peer?.alive === true;
  }

  get account(): SandboxAccount | null {
    return this.#account;
  }

  get lastError(): string | null {
    return this.#lastError;
  }

  /** Whether the app-server runs under the bridge, so a control-plane restart leaves its turns running. */
  get reattaches(): boolean {
    return this.#cfg.sandbox.codexBridge && typeof this.#container.attachCodexBridge === "function";
  }

  /** The last start joined an app-server already running, with nothing it sent lost: its turns go on. */
  get reattached(): boolean {
    return this.#reattached;
  }

  /** The app-server joined was started with other settings: start a new one once nothing runs on it. */
  get stale(): boolean {
    return this.#stale;
  }

  onNotification(handler: (method: string, params: unknown) => void): void {
    this.#onNotification = handler;
  }

  onServerRequest(handler: (id: string, method: string, params: unknown) => void): void {
    this.#onServerRequest = handler;
  }

  onClosed(handler: (reason: string) => void): void {
    this.#onClosed = handler;
  }

  async start(): Promise<void> {
    if (this.#peer?.alive) return;
    if (this.#starting) return this.#starting;
    this.#starting = this.#doStart().finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  async #doStart(): Promise<void> {
    const extraConfig = [
      "-c",
      'approval_policy="never"',
      "-c",
      'sandbox_mode="danger-full-access"',
      // The optional bridge provider is defined through command-line overrides,
      // so the sandbox config.toml is never rewritten. With no bridge key these
      // arguments are absent and the ChatGPT command line is unchanged.
      ...(this.#bridge?.providerConfigArgs() ?? []),
    ];
    const secretEnv = this.#bridge?.providerEnv();
    this.#reattached = false;
    this.#stale = false;
    const peer = this.reattaches
      ? await this.#attachBridge(extraConfig, secretEnv ?? {})
      : this.#wire(new JsonRpcPeer(this.#container.spawnCodexAppServer(extraConfig, secretEnv), "sandbox-codex"));

    try {
      await peer.request(
        "initialize",
        {
          clientInfo: { name: "personal-agent", title: "Personal Agent", version: "0.1.0" },
          capabilities: { experimentalApi: true },
        },
        this.#cfg.hostCodex.requestTimeoutMs,
      );
      peer.notify("initialized");

      if (this.#cfg.memberRuntime) {
        if (!this.#bridge?.enabled) throw new Error("Member model provider unavailable");
        this.#account = { type: "apiKey", email: null, planType: null };
      } else if (!this.#cfg.hostCodex.enabled) {
        // No ChatGPT login here: this Codex serves only the bridge provider, and
        // Claude Code turns run on their own credential.
        this.#account = { type: this.#bridge?.enabled ? "apiKey" : "none", email: null, planType: null };
      } else {
        const tokens = await this.#hostTokens.getTokens();
        await peer.request(
          "account/login/start",
          {
            type: "chatgptAuthTokens",
            accessToken: tokens.accessToken,
            chatgptAccountId: tokens.chatgptAccountId,
            chatgptPlanType: tokens.planType,
          },
          this.#cfg.hostCodex.requestTimeoutMs,
        );
        const account = (await peer.request("account/read", {}, 20_000)) as {
          account?: { type?: string; email?: string; planType?: string } | null;
        };
        this.#account = {
          type: account?.account?.type ?? "unknown",
          email: account?.account?.email ?? null,
          planType: account?.account?.planType ?? null,
        };
      }
    } catch (err) {
      // Never leave an orphan docker exec / codex process behind.
      this.#lastError = err instanceof Error ? err.message : String(err);
      peer.close();
      throw err;
    }
    this.#lastError = null;
    this.#peer = peer;
    this.#log.info("sandbox codex session ready", { account: this.#account.email, plan: this.#account.planType });
  }

  /** Route what this app-server sends; on a bridge, acknowledge each message once it is handled. */
  #wire(peer: JsonRpcPeer): JsonRpcPeer {
    const ack = () => {
      if (peer.lastSeq !== null) peer.notify("pa/bridge/ack", { seq: peer.lastSeq });
    };
    peer.on("notification", (method, params) => {
      if (method === "pa/bridge/hello") {
        this.#onHello?.(params as BridgeHello);
        return;
      }
      this.#routeNotification(method, params);
      // Streamed text is acknowledged by the next whole event, which is written only after it.
      if (!/delta$/i.test(method)) ack();
    });
    peer.on("warning", (message) => this.#log.warn("sandbox codex warning", { message }));
    peer.on("closed", (reason) => {
      // Retired on purpose with nothing running on it (restartIdle), or never started: the next use starts a new one.
      if (peer === this.#retired || peer !== this.#peer) return;
      this.#log.warn("sandbox codex app-server closed", { reason });
      this.#peer = null;
      for (const [, resolve] of this.#pendingRequests) resolve({ decision: "cancel" });
      this.#pendingRequests.clear();
      // Under the bridge only the connection may have broken (sandboxd restarted, say): Codex and its
      // turns are joined again before they are given up; a new Codex in their place means they are lost.
      if (this.reattaches) {
        void this.#rejoin().then((joined) => {
          if (!joined) this.#onClosed?.(reason);
        });
        return;
      }
      this.#onClosed?.(reason);
    });

    // Server-initiated requests: approvals/input are surfaced to the UI; token
    // refresh is answered immediately from the host Codex.
    peer.onAnyServerRequest((method, params, id) => {
      ack();
      if (method === "account/chatgptAuthTokens/refresh") {
        if (this.#cfg.memberRuntime || !this.#cfg.hostCodex.enabled)
          return Promise.reject(new Error("ChatGPT credentials are unavailable in this runtime"));
        return this.#refreshTokens(params as { previousAccountId?: string | null });
      }
      // A background title thread must never raise a UI approval: deny it here
      // rather than letting it be attributed to the active user conversation.
      // Tombstoned threads keep being denied so a late approval cannot leak either.
      const auxThreadId = (params as { threadId?: unknown } | undefined)?.threadId;
      if (typeof auxThreadId === "string" && this.#threads.has(auxThreadId)) {
        return Promise.resolve(denyForAuxThread(method));
      }
      const key = String(id);
      return new Promise((resolve) => {
        this.#pendingRequests.set(key, resolve);
        this.#onServerRequest?.(key, method, params);
      });
    });
    return peer;
  }

  /** Join the bridged Codex again after the connection broke; false when its turns are lost. */
  async #rejoin(): Promise<boolean> {
    const until = Date.now() + REJOIN_FOR_MS;
    for (;;) {
      try {
        await this.start();
        return this.#reattached;
      } catch {
        if (Date.now() >= until) return false;
        await delay(REJOIN_EVERY_MS);
      }
    }
  }

  /**
   * Join the app-server the bridge keeps in the sandbox, starting the bridge first when none
   * serves. Everything it sent that this control plane did not acknowledge comes again after
   * the hello; a hello with nothing lost from an initialized Codex means its turns carry on.
   */
  async #attachBridge(extraConfig: string[], secretEnv: Record<string, string>): Promise<JsonRpcPeer> {
    const key = createHash("sha256")
      .update(JSON.stringify([this.#container.codexAppServerArgv(extraConfig), secretEnv]))
      .digest("hex")
      .slice(0, 16);
    let started = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const peer = this.#wire(new JsonRpcPeer(this.#container.attachCodexBridge(), "sandbox-codex"));
      const hello = await new Promise<BridgeHello | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 15_000);
        this.#onHello = (h) => {
          clearTimeout(timer);
          resolve(h);
        };
        peer.once("closed", () => {
          clearTimeout(timer);
          resolve(null);
        });
        peer.notify("pa/bridge/attach", { after: 0 });
      });
      this.#onHello = null;
      if (hello) {
        this.#reattached = !hello.fresh && !hello.gap;
        this.#stale = hello.key !== key;
        if (!hello.fresh) this.#log.info("joined the running sandbox codex", { lost: hello.gap, stale: this.#stale });
        return peer;
      }
      peer.close();
      if (!started) {
        await this.#container.startCodexBridge(extraConfig, secretEnv, key);
        started = true;
      } else await delay(250);
    }
    throw new Error("sandbox codex bridge did not start");
  }

  #routeNotification(method: string, params: unknown): void {
    // thread/started can arrive before thread/start's reply (even after timeout).
    // An ephemeral classifier is never a user conversation.
    if (method === "thread/started" && (params as { thread?: { ephemeral?: boolean } })?.thread?.ephemeral) return;
    // Observe before auxiliary routing: dispatch/title calls also consume tokens.
    if (method === "thread/tokenUsage/updated") {
      try {
        this.usage?.codex(params);
      } catch {
        this.#log.error("token usage persistence failed");
      }
    }
    const threadId = (params as { threadId?: unknown } | undefined)?.threadId;
    if (typeof threadId === "string") {
      const subscribers = this.#threads.subscribers.get(threadId);
      if (subscribers) {
        for (const subscriber of subscribers) {
          try {
            subscriber(method, params);
          } catch (err) {
            this.#log.warn("aux thread notification handler failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return;
      }
      if (this.#threads.discarded.has(threadId)) {
        // Still dropped; once the turn truly ends the tombstone can be released.
        if (method === "turn/completed") this.#threads.discarded.delete(threadId);
        return;
      }
    }
    this.#onNotification?.(method, params);
  }

  /** Read-only main-agent planning; receives bounded metadata, never executes a task. */
  planTask(
    prompt: string,
    developerInstructions?: string,
    model?: string,
    onTiming?: DispatchTimingSink,
  ): Promise<string | null> {
    return this.#aux.planTask(prompt, developerInstructions, model, onTiming);
  }

  /** A short task title; null on any failure. */
  titleTask(prompt: string, model?: string): Promise<string | null> {
    return this.#aux.titleTask(prompt, model);
  }

  /** One run of the account's knowledge maintainer, in a read-only ephemeral thread. */
  maintainKb(
    prompt: string,
    developerInstructions: string,
    opts: { member: boolean; servers: Record<string, unknown>; timeoutMs: number },
  ): Promise<{ text: string | null; error: string | null; timedOut?: boolean }> {
    return this.#aux.maintainKb(prompt, developerInstructions, opts);
  }

  async #refreshTokens(params: { previousAccountId?: string | null }): Promise<unknown> {
    this.#log.info("sandbox requested chatgpt token refresh", { previousAccountId: params?.previousAccountId ?? null });
    const tokens = await this.#hostTokens.getTokens({ force: true });
    return {
      accessToken: tokens.accessToken,
      chatgptAccountId: tokens.chatgptAccountId,
      chatgptPlanType: tokens.planType,
    };
  }

  async listModels(): Promise<CodexModel[]> {
    await this.start();
    const res = (await this.#peer!.request("model/list", {}, 20_000)) as {
      data?: Array<{
        id: string;
        model: string;
        displayName: string;
        description: string;
        isDefault: boolean;
        supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
        defaultReasoningEffort?: string | null;
        inputModalities?: string[];
      }>;
    };
    return (res.data ?? []).map((m) => ({
      id: m.id,
      model: m.model,
      displayName: m.displayName,
      description: m.description,
      isDefault: m.isDefault,
      supportedReasoningEfforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort),
      defaultReasoningEffort: m.defaultReasoningEffort ?? null,
      inputModalities: m.inputModalities ?? ["text"],
    }));
  }

  async startThread(
    opts: {
      cwd?: string;
      model?: string;
      modelProvider?: string;
      developerInstructions?: string;
      browserTask?: BrowserTask;
    } = {},
  ): Promise<{ threadId: string; model: string; cwd: string; modelProvider: string | null }> {
    await this.start();
    const res = (await this.#peer!.request(
      "thread/start",
      {
        ...executionThreadConfig(this.#cfg, opts.browserTask),
        cwd: opts.cwd ?? this.#cfg.sandbox.containerWorkspaceDir,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.modelProvider ? { modelProvider: opts.modelProvider } : {}),
        ...(opts.developerInstructions !== undefined ? { developerInstructions: opts.developerInstructions } : {}),
      },
      60_000,
    )) as { thread: { id: string }; model: string; cwd: string; modelProvider?: string | null };
    return { threadId: res.thread.id, model: res.model, cwd: res.cwd, modelProvider: res.modelProvider ?? null };
  }

  /**
   * Fork a thread onto another provider, keeping its history.
   *
   * Codex only honours `modelProvider` at thread creation, so an existing
   * conversation that switches providers must continue on a fork. A turn on the
   * same provider keeps using `resumeThread` and never forks.
   */
  async forkThread(
    threadId: string,
    opts: {
      model?: string;
      modelProvider?: string;
      cwd?: string;
      developerInstructions?: string;
      browserTask?: BrowserTask;
    } = {},
  ): Promise<{ threadId: string; model: string; cwd: string; modelProvider: string | null }> {
    await this.start();
    const res = (await this.#peer!.request(
      "thread/fork",
      {
        threadId,
        ...executionThreadConfig(this.#cfg, opts.browserTask),
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.modelProvider ? { modelProvider: opts.modelProvider } : {}),
        ...(opts.developerInstructions !== undefined ? { developerInstructions: opts.developerInstructions } : {}),
      },
      60_000,
    )) as { thread: { id: string }; model: string; cwd: string; modelProvider?: string | null };
    return { threadId: res.thread.id, model: res.model, cwd: res.cwd, modelProvider: res.modelProvider ?? null };
  }

  async resumeThread(threadId: string, developerInstructions?: string, browserTask?: BrowserTask): Promise<void> {
    await this.start();
    await this.#peer!.request(
      "thread/resume",
      {
        threadId,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        ...(developerInstructions !== undefined ? { developerInstructions } : {}),
        ...executionThreadConfig(this.#cfg, browserTask),
      },
      60_000,
    );
  }

  async startTurn(params: {
    threadId: string;
    text: string;
    attachments?: Array<{ path: string; kind: "image" | "file"; name?: string }>;
    model?: string | null;
    effort?: string | null;
    cwd?: string | null;
    clientUserMessageId?: string | null;
    summary?: "none" | "auto" | "concise" | "detailed" | null;
  }): Promise<string> {
    await this.start();
    const files = (params.attachments ?? []).filter((a) => a.kind === "file");
    const text = files.length
      ? `${params.text}${params.text ? "\n\n" : ""}Attachments have been uploaded to the sandbox and can be read directly:\n${files.map((f) => `- ${f.path}`).join("\n")}`
      : params.text;
    const input: Array<Record<string, unknown>> = [{ type: "text", text }];
    for (const image of (params.attachments ?? []).filter((a) => a.kind === "image")) {
      input.push({ type: "localImage", path: image.path });
    }
    const res = (await this.#peer!.request(
      "turn/start",
      {
        threadId: params.threadId,
        approvalPolicy: "never",
        sandboxPolicy: { type: "dangerFullAccess" },
        input,
        ...(params.model ? { model: params.model } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.clientUserMessageId ? { clientUserMessageId: params.clientUserMessageId } : {}),
        // Only opt into summaries when asked; never send raw chain-of-thought.
        ...(params.summary && params.summary !== "none" ? { summary: params.summary } : {}),
      },
      60_000,
    )) as { turn: { id: string } };
    return res.turn.id;
  }

  /**
   * Compact a loaded thread's context in place (`thread/compact/start`) and wait
   * for the compaction turn to end. Its notifications are kept out of the
   * conversation's stream (only token usage is still counted), as for the
   * auxiliary threads. One that outlives the budget is interrupted.
   */
  async compactThread(threadId: string, timeoutMs = 10 * 60_000): Promise<string> {
    await this.start();
    const peer = this.#peer!;
    let turnId: string | null = null;
    let finish!: (status: string) => void;
    const done = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const onClosed = () => finish("closed");
    this.#threads.subscribers.set(
      threadId,
      new Set([
        (method, params) => {
          const turn = (params as { turn?: { id?: unknown; status?: unknown } } | undefined)?.turn;
          if (method === "turn/started" && typeof turn?.id === "string") turnId = turn.id;
          if (method === "turn/completed") finish(typeof turn?.status === "string" ? turn.status : "unknown");
        },
      ]),
    );
    peer.once("closed", onClosed);
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref?.();
    try {
      await peer.request("thread/compact/start", { threadId }, 30_000);
      const status = await done;
      if (status === "timeout" && turnId && peer.alive) {
        await peer.request("turn/interrupt", { threadId, turnId }, 5_000).catch(() => undefined);
      }
      return status;
    } finally {
      clearTimeout(timer);
      peer.off("closed", onClosed);
      this.#threads.subscribers.delete(threadId);
    }
  }

  async interrupt(threadId: string, turnId: string): Promise<void> {
    if (!this.#peer?.alive) return;
    await this.#peer.request("turn/interrupt", { threadId, turnId }, 30_000);
  }

  async steerTurn(params: {
    threadId: string;
    expectedTurnId: string;
    text: string;
    attachments?: Array<{ path: string; kind: "image" | "file"; name?: string }>;
  }): Promise<void> {
    if (!this.#peer?.alive) throw new Error("Codex connection is unavailable");
    const files = (params.attachments ?? []).filter((a) => a.kind === "file");
    const text =
      params.text +
      (files.length ? `\nAttachments have been uploaded to the sandbox:\n${files.map((a) => a.path).join("\n")}` : "");
    const input: Array<Record<string, unknown>> = [{ type: "text", text }];
    for (const a of params.attachments ?? []) if (a.kind === "image") input.push({ type: "localImage", path: a.path });
    const result = (await this.#peer.request(
      "turn/steer",
      { threadId: params.threadId, expectedTurnId: params.expectedTurnId, input },
      30_000,
    )) as { turnId: string };
    if (result.turnId !== params.expectedTurnId)
      throw new Error("Steering acknowledgement did not match the requested turn");
  }

  /** Answer a held server request (approval / user input). */
  answer(id: string, result: unknown): boolean {
    const resolve = this.#pendingRequests.get(id);
    if (!resolve) return false;
    this.#pendingRequests.delete(id);
    resolve(result);
    return true;
  }

  cancelAllPending(): void {
    for (const [id, resolve] of this.#pendingRequests) {
      this.#pendingRequests.delete(id);
      resolve({ decision: "cancel" });
    }
  }

  /**
   * Stop the app-server so the next use starts one that reads the sandbox's tool
   * policy anew (Codex reads requirements.toml once, at start). Only while no
   * dispatcher or title thread runs on it; the caller makes sure no turn does.
   */
  restartIdle(): boolean {
    const peer = this.#peer;
    if (!peer) return true;
    if (this.#aux.running || this.#threads.subscribers.size || this.#pendingRequests.size) return false;
    this.#retired = peer;
    this.#peer = null;
    // Under the bridge, closing only detaches: the bridge is told to stop Codex.
    if (this.reattaches) peer.notify("pa/bridge/retire");
    peer.close();
    this.#stale = false;
    this.#log.info("sandbox codex restarted for a new tool policy");
    return true;
  }

  close(): void {
    this.cancelAllPending();
    this.#threads.clear();
    this.#peer?.close();
    this.#peer = null;
    this.#account = null;
  }
}

/** Safe refusal for any approval raised by an auxiliary title thread. */
function denyForAuxThread(method: string): unknown {
  if (method === "item/tool/requestUserInput") return { answers: {} };
  if (method === "mcpServer/elicitation/request") return { action: "decline", content: null };
  if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
  if (method === "applyPatchApproval" || method === "execCommandApproval") return { decision: "denied" };
  return { decision: "decline" };
}
