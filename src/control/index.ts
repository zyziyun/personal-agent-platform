import http from "node:http";
import { Analytics } from "./analytics.js";
import path from "node:path";
import { MemberModelGateway } from "./memberModelGateway.js";
import { Jev } from "./jev.js";
import { ResendMailer, SignupCodes, type Mailer } from "./auth/signupCode.js";
import { AccountCodes } from "./auth/accountCode.js";
import { HaCameras } from "./camera/index.js";
import { TaskKbMaintainer } from "./taskKb/maintainer.js";
import { UserRuntimes } from "./tenants.js";
import { loadConfig, ensureDataDirs, type Config } from "./config.js";
import { Logger } from "../common/logger.js";
import { openDb, type Db } from "./db.js";
import { runInLocale, t } from "./i18n/index.js";
import { readLocale } from "./locale.js";
import { UsageLedger } from "./usage.js";
import { SessionStore } from "./auth/sessions.js";
import { TicketStore } from "./auth/tickets.js";
import { LoginRateLimiter } from "./auth/ratelimit.js";
import { ensureOwner, OWNER_USER_ID } from "./auth/owner.js";
import { activeMembers } from "./auth/suspension.js";
import { SandboxContainer, type ContainerState } from "./sandbox/container.js";
import type { SandboxNode } from "./sandbox/node.js";
import { SandboxNodes } from "./sandbox/nodes.js";
import { DocumentService } from "./documents/service.js";
import { BrowserRuntime } from "./browser/runtime.js";
import { BrowserService } from "./browser/service.js";
import type { BrowserRuntimeLike } from "./browser/lifecycle.js";
import { HostTokenSource } from "./codex/hostTokens.js";
import { SandboxCodexSession } from "./codex/sandboxCodex.js";
import { AgentManager } from "./codex/manager.js";
import { BridgeModel } from "./bridgeModel.js";
import { ClaudeCodeHarness } from "./claudeCode.js";
import { handBackToAgent, pruneBeforeSnapshot, TabServer } from "./browser/tabs.js";
import { readAgentSettings } from "./settings.js";
import { ClaudeCodeSession } from "./codex/claudeSession.js";
import { HarnessSession } from "./codex/harnessSession.js";
import { PaClient } from "./pa/client.js";
import { createApp, handleUpgrade } from "./http/server.js";
import { TaskService } from "./tasks/taskService/index.js";
import type { AppContext } from "./context.js";
import { ACTIVE_TASKS, SandboxIdle } from "./sandbox/idle.js";
import { OnDemandPrograms } from "./sandbox/programs.js";
import { startVaultAutofill, Vault } from "./vault.js";
import { loadApns, PushService, startTaskNotifications } from "./push.js";
import { wireSharing } from "./wire/sharing.js";
import { wireHome } from "./wire/home.js";
import { wireDevices } from "./wire/devices.js";
import { wireAgentTools } from "./wire/agentTools.js";

export interface Bootstrapped {
  ctx: AppContext;
  db: Db;
  shutdown: () => Promise<void>;
}

export interface BootstrapOptions {
  config?: Config;
  log?: Logger;
  /** Skip owner creation (used by tests that pre-seed the DB). */
  skipOwner?: boolean;
  identity?: { id: string; username: string; role: string };
  deferAgentInit?: boolean;
  /** The node this runtime's sandbox lives on (members: chosen by the tenant layer). */
  node?: SandboxNode;
  /** The configured sandbox nodes (the owner's runtime picks its node from them). */
  nodes?: SandboxNodes;
  /** Test seams: replace the sandbox-backed collaborators. */
  overrides?: {
    codex?: import("./codex/manager.js").CodexSessionLike;
    container?: SandboxContainer;
    pa?: PaClient;
    documents?: DocumentService;
    browserRuntime?: BrowserRuntimeLike;
    cameras?: HaCameras;
    /** Replaces Resend for the registration code email (and turns that code on). */
    mailer?: Mailer;
  };
}

export async function bootstrap(opts: BootstrapOptions = {}): Promise<Bootstrapped> {
  const cfg = opts.config ?? loadConfig();
  ensureDataDirs(cfg);
  const log =
    opts.log ??
    new Logger(process.env.PA_LOG_LEVEL === "debug" ? "debug" : "info", `${cfg.logDir}/personal-agent.log`, true);
  const db = openDb(cfg.dbPath);
  // A member's lines name the account (its runtime's lines share one output with every other account's).
  if (!opts.log && cfg.runtimeUserId) {
    const row = db.prepare("SELECT username FROM owners WHERE id=?").get(cfg.runtimeUserId) as
      { username: string } | undefined;
    log.setAccount(row?.username ?? cfg.runtimeUserId);
  }
  // Everything this runtime starts on its own writes for people in its account's language.
  return runInLocale(
    () => readLocale(db),
    () => bootstrapRuntime(opts, cfg, log, db),
  );
}

async function bootstrapRuntime(opts: BootstrapOptions, cfg: Config, log: Logger, db: Db): Promise<Bootstrapped> {
  if (!cfg.memberRuntime)
    cfg.protectedMemberPorts = (
      db.prepare("SELECT value FROM meta WHERE key LIKE 'sandbox_port:%'").all() as { value: string }[]
    ).map((x) => Number(x.value));

  if (opts.identity) {
    const u = opts.identity;
    db.prepare(
      "INSERT INTO owners (id,username,role,password_hash,password_salt,password_params,created_at) VALUES (?,?,?,'disabled','disabled','{}',?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,role=excluded.role",
    ).run(u.id, u.username, u.role, Date.now());
  }

  if (!opts.skipOwner) {
    const result = await ensureOwner(db, {
      password: cfg.ownerPassword,
      secretPath: cfg.ownerSecretPath,
      log,
      reset: cfg.ownerPasswordReset,
    });
    if (result.generatedSecretPath) {
      log.warn("owner secret written to the local file (0600); read it there, it is never logged", {
        path: result.generatedSecretPath,
        reset: Boolean(result.reset),
      });
    }
  }

  const sessions = new SessionStore(db, cfg.sessionTtlMs, cfg.sessionIdleRenewMs);
  const tickets = new TicketStore(db, cfg.ticketTtlMs);
  const limiter = new LoginRateLimiter(db, {
    maxFailures: cfg.loginMaxFailures,
    windowMs: cfg.loginWindowMs,
    lockoutMs: cfg.loginLockoutMs,
  });
  const container =
    opts.overrides?.container ?? new SandboxContainer(cfg, log, opts.node ?? (await ownerNode(cfg, db, opts.nodes)));
  const documents = opts.overrides?.documents ?? new DocumentService(cfg, log, container);
  const hostTokens = new HostTokenSource(cfg, log);
  // One instance per process: on a member runtime it is the provider that reaches
  // the member gateway (holding the member's token in memory only); off for the owner.
  const bridge = new BridgeModel(cfg, log);
  const claudeCode = new ClaudeCodeHarness(cfg, log);
  const usage = new UsageLedger(db, cfg.runtimeUserId ?? OWNER_USER_ID);
  usage.backfill();
  const sandboxCodex = new SandboxCodexSession(cfg, log, container, hostTokens, bridge, 90_000, usage);
  // Without a Claude Code credential the session is the plain Codex one, exactly as before.
  const codex =
    opts.overrides?.codex ??
    (claudeCode.enabled
      ? new HarnessSession(sandboxCodex, new ClaudeCodeSession(cfg, log, container, claudeCode, usage), () =>
          claudeCode.owns(readAgentSettings(db).model ?? cfg.agent.defaultModel),
        )
      : sandboxCodex);
  const browserRuntime = new BrowserRuntime(cfg, log, container);
  // A test seam replaces the container-facing runtime; the state machine itself
  // is always the production one.
  const resolvedBrowserRuntime: BrowserRuntimeLike = opts.overrides?.browserRuntime ?? browserRuntime;
  // Tab-scoped browser tools need the real sandbox; a test seam keeps the legacy tools.
  const tabs =
    opts.overrides?.browserRuntime || opts.overrides?.container
      ? null
      : new TabServer(cfg, log, container, browserRuntime);
  const browser = new BrowserService({
    cfg,
    log,
    // A test override replaces only the container-facing runtime, so the state
    // machine under test is the same one production uses.
    runtime: tabs ? pruneBeforeSnapshot(resolvedBrowserRuntime, tabs) : resolvedBrowserRuntime,
    // A member runtime gets the central analytics after it is built (UserRuntimes), so it is looked up when the event comes.
    onEvent: (event) => {
      if (event.type === "wake.failed")
        ctx.analytics?.track("browser_restore_failed", {
          userId: cfg.runtimeUserId ?? OWNER_USER_ID,
          props: { reason: event.reason ?? "other" },
        });
    },
  });
  // The manager protects the browser for the whole of every managed turn, so a
  // lease must exist before this point (a queued turn can start on construction).
  const agent = new AgentManager({ cfg, db, log, codex, browser, bridge, claudeCode, tabs });
  const pa = opts.overrides?.pa ?? new PaClient(log, container);

  const jev = new Jev(cfg, log);
  // Registration is the root runtime's; a member runtime never sends it.
  const mailer = opts.skipOwner
    ? undefined
    : (opts.overrides?.mailer ?? (cfg.resendApiKey ? new ResendMailer(cfg.resendApiKey) : undefined));
  if (!opts.skipOwner && !mailer)
    log.warn("no Resend API key: password registration does not verify the email (PA_RESEND_SECRETS_FILE)");
  const tasks = new TaskService(db, cfg, agent, codex, container, jev);
  // A member's runtime is told this from the main database (tenants.ts); here it is the main one.
  if (!cfg.memberRuntime) tasks.setLastOpened(() => SessionStore.lastSeen(db, cfg.runtimeUserId ?? OWNER_USER_ID));
  tasks.setHumanTabRelease((key) =>
    handBackToAgent(
      key,
      tabs,
      ctx.userBrowser
        ? {
            view: (k) => ctx.userBrowser!.view(cfg.runtimeUserId ?? "", k),
            control: (k, action) => ctx.userBrowser!.control(cfg.runtimeUserId ?? "", k, action),
          }
        : null,
    ),
  );
  const ctx: AppContext = {
    jev,
    ...(mailer
      ? {
          signupCodes: new SignupCodes(db, mailer, cfg.mailFrom, log),
          accountCodes: new AccountCodes(db, mailer, cfg.mailFrom, log),
        }
      : {}),
    tasks,
    // Member runtimes record into the central database instead (UserRuntimes hands them the root's).
    ...(opts.skipOwner ? {} : { analytics: new Analytics(db, log) }),
    vault: new Vault(db, cfg.dataDir, cfg.runtimeUserId ?? OWNER_USER_ID),
    cfg,
    db,
    log,
    sessions,
    tickets,
    limiter,
    container,
    hostTokens,
    codex,
    agent,
    pa,
    documents,
    browser,
    browserRuntime: resolvedBrowserRuntime,
    tabs,
    programs: new OnDemandPrograms({ container, log, idleMs: cfg.sandbox.programIdleMs }),
    startedAt: Date.now(),
    sandboxSetupError: null,
    sandboxSurfaces: null,
    cameras: opts.overrides?.cameras ?? HaCameras.from(cfg, log) ?? undefined,
  };

  // The account's knowledge maintainer reads its finished tasks; started with the runtime (startTaskKb).
  ctx.taskKb = new TaskKbMaintainer({
    db,
    cfg,
    log,
    codex,
    container,
    idleState: () => ctx.idle?.state,
    overQuota: () => {
      const q = tasks.quota();
      return q?.exceeded ? q.resetsAt : null;
    },
    shared: () => ctx.sharedKb,
    busy: async () => {
      const s = await agent.status();
      return (
        s.activeTurns.length > 0 ||
        s.queuedTurns > 0 ||
        !!db.prepare(`SELECT 1 FROM tasks WHERE status IN (${ACTIVE_TASKS}) LIMIT 1`).get()
      );
    },
  });
  tasks.onTaskCompleted((id) => ctx.taskKb?.taskCompleted(id));

  if (!opts.deferAgentInit) {
    await agent.init();
    tasks.init();
  }

  const maintenance = setInterval(() => {
    try {
      sessions.purgeExpired();
      tickets.purge();
    } catch (err) {
      log.warn("maintenance failed", { error: String(err) });
    }
  }, 10 * 60_000);
  maintenance.unref?.();

  const shutdown = async (): Promise<void> => {
    clearInterval(maintenance);
    ctx.taskKb?.stop();
    tasks.close();
    agent.shutdown();
    // Stops only this service's own timers. It never signals the browser: a
    // control-plane restart must leave a running Chromium untouched.
    browser.shutdown();
    hostTokens.close();
    try {
      db.close();
    } catch {
      /* already closed */
    }
  };

  return { ctx, db, shutdown };
}

/** The owner's sandbox stays on the first node unless the database records another. */
async function ownerNode(cfg: Config, db: Db, nodes = new SandboxNodes(cfg)): Promise<SandboxNode> {
  return cfg.memberRuntime ? nodes.nodes[0]! : await nodes.assign(db, cfg.runtimeUserId ?? OWNER_USER_ID, true);
}

/** Best-effort browser and program setup after every container start; never throws. */
async function prepareSandboxBrowser(ctx: AppContext): Promise<void> {
  const { cfg, log, container } = ctx;
  // The editor and notebook start on first use (ctx.programs); from the next container start on
  // the image no longer starts them at boot. Best effort: without it they only cost memory.
  ctx.programs?.reset();
  try {
    await ctx.programs?.disableBootStart();
  } catch (err) {
    log.warn("sandbox programs keep their boot start", { error: err instanceof Error ? err.message : String(err) });
  }
  // Before anything restarts the browser: without it, every browser exit deletes every cookie.
  try {
    if (await container.keepBrowserCookies()) log.info("sandbox browser keeps cookies across restarts");
  } catch (err) {
    log.warn("sandbox browser cookie policy not written", { error: err instanceof Error ? err.message : String(err) });
  }
  // Sites block a browser whose identity does not add up; best effort, never fatal.
  try {
    // Sites also reject the image's old Chromium build; a newer one replaces it when configured.
    let build: { binary: string; libraryPath: string } | null = null;
    let buildFailed = false;
    if (cfg.browser.build) {
      try {
        build = await container.ensureBrowserBuild(cfg.browser.build);
      } catch (err) {
        buildFailed = true;
        log.warn("browser build not checked; leaving the browser as it is", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Without a checked build, aligning would switch the running browser back to the image's
    // older Chromium, which cannot open a profile the newer build upgraded; the next start retries.
    if (buildFailed) log.warn("sandbox browser identity not aligned: browser build unavailable");
    else if (await container.alignBrowserIdentity(cfg.browser.timezone, build))
      log.info("sandbox browser identity aligned", {
        timezone: cfg.browser.timezone,
        binary: build?.binary ?? "image",
      });
  } catch (err) {
    log.warn("sandbox browser identity not aligned", { error: err instanceof Error ? err.message : String(err) });
  }
  // A browser released before a stop stays released at the next boot (~2 s of a cold start); best effort.
  try {
    if (await container.patchBrowserBoot()) log.info("sandbox boot no longer starts a released browser");
  } catch (err) {
    log.warn("sandbox boot still starts the browser", { error: err instanceof Error ? err.message : String(err) });
  }
  // Phone keyboards typed every tap twice through the image's noVNC; best effort, never fatal.
  try {
    if (await container.patchNoVnc()) log.info("sandbox noVNC keyboard patched");
  } catch (err) {
    log.warn("sandbox noVNC keyboard not patched", { error: err instanceof Error ? err.message : String(err) });
  }
  // A tab server from an older version stays attached to every page (an older one
  // left automation traces sites detect); replace it now rather than at the next task.
  void ctx.tabs?.ensure().catch((err) => log.warn("browser tab server not refreshed", { error: String(err) }));
  // Word, Excel and PowerPoint tools belong to every sandbox; install what is missing in the background.
  void ctx.documents.ensureProvisioned().catch((err) => log.warn("document tools not checked", { error: String(err) }));
  // So do the market data libraries and then the photo retouching tools (one install at a time), ready before
  // the first question; never part of the start itself.
  void Promise.resolve()
    .then(() => container.ensureMarketLibraries())
    .then((installed) => installed && log.info("market data libraries installed"))
    .catch((err) => log.warn("market data libraries not installed", { error: String(err).slice(0, 300) }))
    .then(() => container.ensurePhotoLibraries())
    .then((installed) => installed && log.info("photo tools installed"))
    .catch((err) => log.warn("photo tools not installed", { error: String(err).slice(0, 300) }));
}

/** Bring the sandbox container and Codex session up in the background. */
export async function startSandboxRuntime(
  ctx: AppContext,
  containerUp?: () => void,
  ready?: ContainerState,
): Promise<void> {
  const { cfg, log, container, agent } = ctx;
  if (!cfg.sandbox.autostart) {
    log.info("sandbox autostart disabled by configuration");
    return;
  }
  try {
    // A node this control plane cannot drive is refused before anything is asked of it.
    const compat = await container.node.check(0);
    if (!compat.ok) throw new Error(compat.error ?? t().http.common.nodeUnavailable);
    // A caller that has just brought the container up passes its state: provisioning it twice
    // doubled a new account's first start (32 s on a busy node).
    const state = ready ?? (await container.ensureRunning());
    log.info("sandbox container ready", { name: state.image, healthy: state.healthy });
    containerUp?.();
  } catch (err) {
    ctx.sandboxSetupError = err instanceof Error ? err.message : String(err);
    log.error("sandbox container failed to start", { error: ctx.sandboxSetupError });
    return;
  }
  try {
    // The agent's session and the browser's preparation do not depend on each other; overlapping
    // them is most of what a cold start can still save (each step is a few container calls).
    const started = Date.now();
    const [, sessionError] = await Promise.all([
      prepareSandboxBrowser(ctx),
      agent.ensureSession().then(
        () => null,
        (err: unknown) => err,
      ),
    ]);
    // Rethrows what ensureSession rejected with, unchanged.
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    if (sessionError) throw sessionError;
    ctx.sandboxSetupError = null;
    log.info("codex session established", { ms: Date.now() - started });
    try {
      ctx.sandboxSurfaces = await container.surfaces();
    } catch (err) {
      log.warn("surface probe failed", { error: String(err) });
    }
  } catch (err) {
    ctx.sandboxSetupError = err instanceof Error ? err.message : String(err);
    log.error("codex session failed to start", { error: ctx.sandboxSetupError });
    return;
  }
}

/**
 * Refresh the managed sandbox content (the workspace AGENTS.md template and the
 * document skill) once per startup.
 *
 * `startSandboxRuntime` already seeds, but only when it actually brings the
 * sandbox up. On an already-healthy container it returns early, so a version
 * that adds a new managed skill would never reach the running sandbox. This is
 * deliberately fire-and-forget and failure-tolerant: a sandbox that cannot be
 * reached must not stop the console from serving chat.
 */
export async function refreshSandboxContent(ctx: AppContext): Promise<void> {
  if (!ctx.cfg.sandbox.autostart) return;
  try {
    const state = await ctx.container.inspect();
    if (!state.exists || !state.running) return;
    await ctx.container.seedWorkspace();
    // The managed document scripts (and the published `pa-doc` copy) live in
    // the persistent tool directory, so a start that ships a newer script must
    // sync them into an already-running sandbox too - otherwise it keeps running
    // the previous revision. `ensureScripts` is a cheap digest check that only
    // writes files/chmod; it never runs apt/pip, so this stays off the chat
    // critical path. A sandbox that cannot be reached is logged and ignored.
    try {
      await ctx.documents.ensureScripts();
    } catch (err) {
      ctx.log.warn("sandbox document script refresh failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } catch (err) {
    ctx.log.warn("sandbox content refresh failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

export interface RuntimeRecovery {
  stop(): void;
  /** Run one recovery pass immediately (used by tests and manual checks). */
  tick(): Promise<void>;
}

/**
 * Bounded, non-overlapping background recovery for the sandbox container and the
 * Codex session. Without it, a Mac that boots before Docker is ready would stay
 * permanently offline. Only this service's own container and Codex process are
 * touched; every pass is skipped while a previous one is still running, and the
 * loop stops with the process.
 */
export function startRuntimeRecovery(ctx: AppContext, intervalMs = 30_000): RuntimeRecovery {
  let stopped = false;
  let inFlight = false;

  const tick = async (): Promise<void> => {
    // A container stopped (or being started) for idleness is not broken; only wake() brings it back.
    if (stopped || inFlight || ctx.idle?.managing) return;
    inFlight = true;
    try {
      const [ready, state] = await Promise.all([ctx.container.isReady(), ctx.container.inspect()]);
      const needsWork = !ready || !state.running || !ctx.codex.ready;
      if (needsWork || ctx.sandboxSurfaces === null) {
        ctx.log.info("runtime recovery pass", {
          sandboxReady: ready,
          running: state.running,
          codexReady: ctx.codex.ready,
        });
        await startSandboxRuntime(ctx);
      }
      if (ready && state.running) {
        await ctx.programs?.reap().catch((err) =>
          ctx.log.warn("sandbox program stop pass failed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      // A released Chromium is not a broken sandbox. `/health` only proves the
      // container's API is alive; when the container is otherwise healthy this
      // read-only probe reconciles the control plane with reality (out-of-band
      // stop, a crash, or a browser released for idleness) without ever waking
      // it. It must never be part of the `needsWork` decision above, or a sleep
      // would trigger a container-wide restart.
      if (ready && ctx.cfg.browser.enabled) {
        try {
          await ctx.browser.observe();
          // A resident browser found released (before an upgrade, or after a crash)
          // is brought back once, restoring its saved logins, and then stays.
          const seen = ctx.browser.status();
          // Not while the sandbox dozes: that release is the point, and the first use brings it back.
          if (
            !ctx.cfg.browser.releaseWhenIdle &&
            ctx.idle?.state !== "dozing" &&
            (seen.state === "asleep" || seen.restorePending)
          )
            await ctx.browser.wake();
          // Only between tasks and outside a wake/restore, which use those clients themselves:
          // no wake or release starts until the drop is done, and the state is read right before it.
          await ctx.browser.runExclusive(async () => {
            const agent = await ctx.agent.status();
            const now = ctx.browser.status();
            const settled = (now.state === "awake" || now.state === "idle") && !now.restorePending;
            if (settled && agent.activeTurns.length === 0 && agent.queuedTurns === 0) {
              const dropped = await ctx.container.dropImageCdpClients();
              if (dropped.length) ctx.log.info("image browser clients disconnected", { dropped });
            }
          });
        } catch (err) {
          ctx.log.debug?.("browser observe probe failed", { error: err instanceof Error ? err.message : String(err) });
        }
      }
    } catch (err) {
      ctx.log.warn("runtime recovery pass failed", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();

  return {
    tick,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Whole-container idle stop/start for a runtime configured for it (members by default). */
export function startSandboxIdle(ctx: AppContext, intervalMs = 30_000, parked = false): SandboxIdle | null {
  if (!ctx.cfg.sandbox.autostart || !ctx.cfg.sandbox.releaseWhenIdle) return null;
  const idle = new SandboxIdle({
    ctx,
    idleMs: ctx.cfg.sandbox.idleMs,
    coldMs: ctx.cfg.sandbox.coldMs,
    parkBelowFreeBytes: ctx.cfg.sandbox.parkBelowFreeBytes,
    start: startSandboxRuntime,
    intervalMs,
    parked,
  });
  ctx.idle = idle;
  ctx.agent.setSandboxGate(() => idle.wake());
  // A schedule's condition check needs only the container, not the Codex session or the browser.
  ctx.tasks.setSandboxWake(() => idle.wakeContainer());
  return idle;
}

/**
 * The owner's agent and tasks start like a member's: a sandbox found stopped (idle
 * stopping on) stays stopped until first use, so a service start does not wake it.
 * Returns the parked idle manager in that case.
 */
export async function initOwnerRuntime(ctx: AppContext): Promise<SandboxIdle | null> {
  let asleep = false;
  if (ctx.cfg.sandbox.autostart && ctx.cfg.sandbox.releaseWhenIdle) {
    try {
      const state = await ctx.container.inspect();
      asleep = state.exists && !state.running;
    } catch (err) {
      ctx.log.warn("sandbox state unknown at start", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  // The gate goes in before queued work resumes, or it would run against the stopped container.
  const idle = asleep ? startSandboxIdle(ctx, undefined, true) : null;
  await ctx.agent.init({ cold: asleep });
  ctx.tasks.init();
  ctx.taskKb?.start();
  if (asleep) ctx.log.info("sandbox left stopped at start");
  return idle;
}

async function main(): Promise<void> {
  const config = loadConfig();
  config.runtimeUserId = OWNER_USER_ID;
  const nodes = new SandboxNodes(config);
  const { ctx, shutdown } = await bootstrap({ config, nodes, deferAgentInit: true });
  const parked = await initOwnerRuntime(ctx);
  // Every tool server an executor reaches through the member gateway, wired in this order (src/control/wire/).
  const { share, decision, sharedMaintainer } = wireSharing(ctx);
  const { kb, ha, printer, ops } = wireHome(ctx);
  const { deviceLinks, phone, userBrowser, macNative, ios, envs } = wireDevices(ctx);
  const { schedule, taskKb, image, tts, browser: browserGateway } = wireAgentTools(ctx);
  const modelGateway = new MemberModelGateway(ctx.cfg, ctx.log, {
    share,
    decision,
    kb,
    schedule,
    hostTokens: ctx.hostTokens,
    image,
    browser: browserGateway,
    ha,
    printer,
    macNative,
    tts,
    taskKb,
    ios,
    envs,
    ops,
  });
  // Phone notifications: one key pair and one subscription store for every account.
  ctx.push = new PushService({
    db: ctx.db,
    log: ctx.log,
    keyFile: path.join(ctx.cfg.dataDir, "vapid.json"),
    subject: `https://${ctx.cfg.primaryHost}`,
    apns: loadApns(ctx.cfg.apns),
  });
  const ownerNotifications = startTaskNotifications(ctx, ctx.push);
  const ownerVault = startVaultAutofill(ctx);
  const users = new UserRuntimes(ctx, bootstrap, modelGateway, nodes);
  ctx.runtimeForUser = (id) => users.resolve(id);
  modelGateway.quota = async (id) => (await ctx.runtimeForUser!(id)).tasks.quota();
  const app = createApp(ctx);
  const server = http.createServer(app);
  server.on("upgrade", (req, socket, head) =>
    deviceLinks.ownsUpgrade(req)
      ? deviceLinks.handleUpgrade(req, socket, head)
      : phone.ownsUpgrade(req)
        ? phone.handleUpgrade(ctx, req, socket, head)
        : userBrowser.ownsUpgrade(req)
          ? userBrowser.handleUpgrade(ctx, req, socket, head)
          : handleUpgrade(ctx, req, socket, head),
  );

  await new Promise<void>((resolve) => {
    server.listen(ctx.cfg.port, ctx.cfg.bind, () => resolve());
  });
  ctx.log.info("http server listening", { bind: ctx.cfg.bind, port: ctx.cfg.port });

  const members = activeMembers(ctx.db).map((id) =>
    users.resolve(id).catch(() => ctx.log.error("member runtime unavailable", { userId: id })),
  );
  // Requests wait until the accounts are loaded (at most 120 s): a turn that went on through a
  // restart would otherwise meet a gateway that does not know its account yet.
  void modelGateway
    .start(Promise.race([Promise.allSettled(members), new Promise((resolve) => setTimeout(resolve, 120_000).unref())]))
    .catch((err) =>
      ctx.log.error("member gateway failed to start", { error: err instanceof Error ? err.message : String(err) }),
    );
  users.prepareSpare();
  const recovery = startRuntimeRecovery(ctx);
  void recovery.tick();
  const idle = parked ?? startSandboxIdle(ctx);
  // Independent of the health check above, so a new managed skill reaches a
  // sandbox that is already running. Never awaited: chat startup must not wait
  // on the sandbox.
  void refreshSandboxContent(ctx);

  let closing = false;
  const close = async (signal: string) => {
    if (closing) return;
    closing = true;
    ctx.log.info("shutting down", { signal });
    recovery.stop();
    idle?.stop();
    ownerNotifications.stop();
    printer.stop();
    ownerVault.stop();
    server.close();
    modelGateway.close();
    deviceLinks.close();
    sharedMaintainer.stop();
    await users.shutdown();
    ctx.sharedKb?.close();
    await shutdown();
    setTimeout(() => process.exit(0), 200).unref?.();
  };
  process.on("SIGINT", () => void close("SIGINT"));
  process.on("SIGTERM", () => void close("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    ctx.log.error("unhandled rejection", { error: String(reason) });
  });
}

const isDirectRun = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isDirectRun) {
  main().catch((err) => {
    console.error(JSON.stringify({ level: "error", msg: "fatal startup error", error: String(err) }));
    process.exit(1);
  });
}
