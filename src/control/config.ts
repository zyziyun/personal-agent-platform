import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { readSecretFile } from "../common/secrets.js";

export type Config = ReturnType<typeof loadConfig>;

function envStr(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envEnum<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const v = process.env[name];
  return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

export const PROJECT_ROOT = path.resolve(import.meta.dirname, "..", "..");

/** What the console knows about one Home Assistant camera beyond HA itself (PA_HA_CAMERAS). */
export interface HaCameraSpec {
  /** Media source folder of its continuous recording (`<name>_YYYY-MM-DD_HH-MM-SS.mp4` pieces), e.g. `c201`. */
  recordings?: string;
  /** Media source folder of its event clips (`YYYY-MM-DD_HH-MM-SS_<label>.mp4`), e.g. `local/c201-events`. */
  events?: string;
  /** Integration whose `move` (x, y) and `goto_preset` (name) services turn it, e.g. `tapo_ptz`. */
  ptz?: string;
  /** Only these accounts (usernames) see it at all; without it, every account granted Home Assistant. */
  accounts?: string[];
}

/**
 * Parse PA_HA_CAMERAS: a JSON object from camera entity to HaCameraSpec, e.g.
 * `{"camera.c201_go2rtc":{"recordings":"c201","events":"local/c201-events","ptz":"tapo_ptz"},"camera.desk_cam":{"accounts":["owner","member1"]}}`.
 * Malformed entries are dropped: a typo must not open other paths of HA's media.
 */
export function parseCameras(raw: string): Record<string, HaCameraSpec> {
  let data: unknown;
  try {
    data = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const folder = (v: unknown) => (typeof v === "string" && /^[\w-]+(?:\/[\w-]+)*$/.test(v) ? v : undefined);
  const out: Record<string, HaCameraSpec> = {};
  for (const [entity, value] of Object.entries(data as Record<string, unknown>)) {
    if (!/^camera\.[a-z0-9_]+$/.test(entity) || !value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const ptz = typeof v.ptz === "string" && /^[a-z0-9_]+$/.test(v.ptz) ? v.ptz : undefined;
    // A list that isn't one hides the camera from everyone rather than showing it to all.
    const accounts =
      v.accounts === undefined
        ? undefined
        : Array.isArray(v.accounts)
          ? v.accounts.filter((a): a is string => typeof a === "string" && /^[\w.-]+$/.test(a))
          : [];
    out[entity] = {
      recordings: folder(v.recordings),
      events: folder(v.events),
      ptz,
      ...(accounts ? { accounts } : {}),
    };
  }
  return out;
}

/** Parse an `a,b,c` list, trimming and dropping empties. */
export function parseList(v: string): string[] {
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(): {
  protectedMemberPorts?: number[];
  runtimeUserId?: string;
  memberRuntime?: boolean;
  /** The one model a member runtime runs; set by the tenant layer, never by the member. */
  memberModel?: string;
  /** The reasoning effort the administrator assigned this member (`member_effort:<id>`); absent (or `auto`): Auto, Jev picks per task and MEMBER_EFFORT is the fallback. */
  memberEffort?: string;
  memberModelPort?: number;
  /** Publish capability handed to this runtime's sandbox (`pa-share`); set by the share store. */
  share?: { endpoint: string; token: string };
  port: number;
  bind: string;
  dataDir: string;
  dbPath: string;
  ownerSecretPath: string;
  /** `PA_GADGET_TOKEN=` for the voice gadget's bearer token (POST /api/gadget/messages); absent: gadget off. */
  gadgetTokenPath: string;
  /** Where the gadget's usage page reads its JSON (GET /api/gadget/usage), e.g. Usage HUD on the host; empty: off. */
  gadgetUsageUrl: string;
  /** The firmware the gadget updates itself to over Wi-Fi (bin/publish-gadget-firmware.mjs puts it here). */
  gadgetFirmwareDir: string;
  /** Speech recognizer for the composer's voice input (POST /api/asr relays a WAV here); empty: off. */
  asrUrl: string;
  /** The Claude model (owner's credential) that polishes every transcript: the composer's voice input and the gadget's dictation (src/control/dictation.ts). */
  polishModel: string;
  /** The polisher's effort (`output_config.effort`); empty: the model's default. */
  polishEffort: string;
  /** Voice inputs kept for re-running the recognizer (src/control/voiceLog.ts): these usernames, `*` for all; empty: none. */
  voiceLog: { dir: string; users: string[]; days: number };
  /** Google Maps Platform key (Maps Static + Geocoding) for map cards; empty: OpenStreetMap. */
  googleMapsKey: string;
  /** OpenAI API key for what the ChatGPT login's image endpoint does not offer (animated GIFs); empty leaves them off. */
  openaiApiKey: string;
  logDir: string;
  primaryHost: string;
  legacyPrimaryHost?: string;
  workspaceHost: string;
  allowedHosts: string[];
  primaryOrigins: string[];
  workspaceOrigins: string[];
  allowInsecureLoopbackCookies: boolean;
  trustCfConnectingIp: boolean;
  proxyConnectTimeoutMs: number;
  sessionTtlMs: number;
  sessionIdleRenewMs: number;
  ticketTtlMs: number;
  loginMaxFailures: number;
  loginWindowMs: number;
  loginLockoutMs: number;
  /** Where the register form tells people to ask for an invite code; empty means "ask the administrator". */
  inviteEmail: string;
  /** Resend API key for the code a password registration is sent (src/control/auth/signupCode.ts); empty: registration asks for no code. */
  resendApiKey: string;
  /** The sender of that email: `Name <address>`, or a bare address the product's name is put before in the email's language. */
  mailFrom: string;
  googleClientId: string;
  googleClientSecret: string;
  googleRedirectUri: string;
  /** Sign in with Apple's audience: the iOS app's bundle id; empty turns it off. */
  appleClientId: string;
  /** The iOS app's notifications through APNs: a token key (.p8), its key id and team; any missing turns them off. */
  apns: { keyFile: string; keyId: string; teamId: string; topic: string };
  ownerPassword: string;
  ownerPasswordReset: boolean;
  sandbox: {
    networkName?: string;
    image: string;
    containerName: string;
    hostPort: number;
    workspaceVolume: string;
    codexVolume: string;
    browserVolume: string;
    containerWorkspaceDir: string;
    containerCodexHome: string;
    containerUser: string;
    extraEnv: string[];
    readyTimeoutMs: number;
    autostart: boolean;
    fileOpTimeoutMs: number;
    /** Run `codex app-server` under the bridge that outlives the control plane (appServerBridge.ts). On by default. */
    codexBridge: boolean;
    /** Versioned Codex CLI installed into the persistent CODEX_HOME volume. */
    codexVersion: string;
    codexPrefix: string;
    codexBin: string;
    /**
     * Stop the whole container once it is unused and the console is not in the
     * foreground for `idleMs`; it starts again on the next use. On by default.
     */
    releaseWhenIdle: boolean;
    /** The same for member runtimes, also on by default. */
    memberReleaseWhenIdle: boolean;
    /** Members whose sandbox and browser never stop for idleness (`PA_RESIDENT_MEMBERS`), e.g. the voice gadget's account. */
    residentMembers: string[];
    idleMs: number;
    /** The editor and notebook servers start on first use and stop after this long unused. */
    programIdleMs: number;
    /** After `idleMs` the sandbox dozes (browser released, container kept); after this long it is stopped. */
    coldMs: number;
    /** A dozing sandbox is stopped early when the node has less free memory than this (bytes; 0 never). */
    parkBelowFreeBytes: number;
    /** Keep one member sandbox provisioned ahead of the next registration (`PA_SPARE_SANDBOX`). */
    spare: boolean;
  };
  documents: {
    /** Master switch for sandbox document conversion (preview rasterisation). */
    enabled: boolean;
    /** Directory inside the sandbox holding the managed tool scripts + venv. */
    toolDir: string;
    /** Page cap for one preview render; later pages are reported as truncated. */
    maxPages: number;
    /** Hard bound for one conversion step, enforced inside the container. */
    timeoutMs: number;
    /** In-process render cache budget, in bytes. */
    cacheMaxBytes: number;
    /** Renders allowed to run at once; further requests wait for a slot. */
    maxConcurrent: number;
    /** How long a readiness probe result is reused before re-checking. */
    readinessTtlMs: number;
    /** Longest text file the console will show inline, in bytes. */
    textMaxBytes: number;
  };
  agent: {
    /** Model a turn uses when neither the client nor the conversation picked one. */
    defaultModel: string;
    /**
     * Model of the Codex main-session dispatcher's isolated read-only run; never the
     * main conversation model. Keeps its historical env name, PA_TITLE_MODEL.
     */
    titleModel: string;
    /** Upper bound on concurrent main Codex turns across conversations. */
    maxConcurrentTurns: number;
    /** Reasoning summary mode requested for main turns (`none` disables summaries). */
    reasoningSummary: "none" | "auto" | "concise" | "detailed";
    /** Give every account the built-in daily feed schedule (08:00, only after a day with messages). */
    dailyFeed: boolean;
    /**
     * This account's feed time ("HH:MM") instead of 08:00: each member gets its own few minutes
     * after the owner's, so the accounts do not all wake their sandboxes on one node at once.
     */
    dailyFeedAt?: string;
  };
  hostCodex: {
    /**
     * Whether the owner's ChatGPT login comes from a Codex installation next to
     * this process. Off where none exists: owner turns then run on Claude Code,
     * and ChatGPT models are not offered.
     */
    enabled: boolean;
    bin: string;
    home: string;
    tokenRefreshSkewMs: number;
    requestTimeoutMs: number;
    /** Codex's ChatGPT backend, where the member gateway sends a GPT member's requests. */
    chatgptUrl: string;
  };
  /**
   * Only the sandbox Chromium is ever put to sleep. The container, Codex,
   * terminal, code-server and Jupyter are never stopped by this feature - the
   * control plane only releases the browser's own process memory and rebuilds
   * the tabs from a snapshot when the browser is next needed.
   */
  browser: {
    /** Account-scoped readiness callback used only when an actual browser tool runs. */
    readyGateway?: { url: string; token: string };
    /** Master switch; when off the browser lifecycle is a no-op (always awake). */
    enabled: boolean;
    /**
     * Whether a browser nobody holds is released at all. On by default: a released
     * browser comes back from its snapshot (persistent cookies stay in the profile,
     * session cookies and site storage are carried by the snapshot), so logins
     * survive; `0` keeps a resident browser.
     */
    releaseWhenIdle: boolean;
    /**
     * The same for member runtimes, on by default: their browsers are used now and
     * then, and a released one comes back from its snapshot (logins included) on
     * the next use.
     */
    memberReleaseWhenIdle: boolean;
    /** The browser's time zone; it should match where its network egress is. */
    timezone: string;
    /**
     * A newer Chromium than the image ships (sites reject its old build): Debian
     * packages unpacked (never installed) into `toolDir` when the sandbox starts,
     * only on `arch` (`uname -m`) and only if every download matches its `sha256`.
     * Null keeps the image's own browser.
     */
    build: { packages: Array<{ url: string; sha256: string }>; arch: string } | null;
    /** How long the browser may sit with no task/viewer/activity hold before sleeping. */
    idleMs: number;
    /** Viewer heartbeat validity; a viewer that stops heartbeating loses its hold. */
    viewerTtlMs: number;
    /** Container directory (persistent CODEX_HOME volume) holding the managed helper + snapshot. */
    toolDir: string;
    /** Absolute container path of the browser snapshot (0600, never logged). */
    snapshotPath: string;
    /** Bound for one helper invocation (status/snapshot/stop/start). */
    helperTimeoutMs: number;
    /** Bound for waiting until CDP answers after a start. */
    wakeTimeoutMs: number;
    /** How long a stop may take before it is reported as a failure. */
    stopTimeoutMs: number;
    /**
     * What to do when a page holds typed-but-unsubmitted input:
     * `block` refuses the sleep (conservative), `warn` sleeps and reports it.
     */
    dirtyInputPolicy: "block" | "warn";
    /** Under `block`: how long the refusal holds while nobody uses the browser, then it is released anyway. */
    dirtyInputGraceMs: number;
    /** Longest a manual keep-awake pin (the panel's switch or an API caller's) holds the browser. */
    keepAliveMs: number;
  };
  /**
   * The provider a member's sandbox Codex reaches its model through: the member
   * gateway on the host, which adds the owner's credential there. Off for the
   * owner's own runtime; the member gateway switches it on per member runtime.
   */
  bridge: {
    enabled: string;
    /** The member gateway as the sandbox reaches it. */
    baseUrl: string;
    /** The model ids it serves (a GPT member's one model). */
    models: string[];
    providerId: string;
    secretsFile: string;
    envKey: string;
  };
  /** Optional Claude Code harness: an alternative executor for owner task turns. */
  claudeCode: {
    enabled: string;
    /** Pinned CLI, installed into the persistent CODEX_HOME volume like Codex. */
    version: string;
    prefix: string;
    bin: string;
    /** CLAUDE_CONFIG_DIR inside the sandbox: sessions (for --resume) persist here. */
    configDir: string;
    /** Private host file holding CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. */
    secretsFile: string;
    /** Tool-less model for the main-session dispatcher and titles while Claude Code is selected. */
    auxModel: string;
    /** Backend the member gateway forwards Claude requests to with the owner's credential. */
    apiBaseUrl: string;
    /**
     * Member runtimes only: the gateway address the sandbox CLI talks to. The
     * owner's credential never enters a member sandbox; `secretsFile` then holds
     * that member's own gateway token.
     */
    gatewayUrl?: string;
  };
  /**
   * Jev (TypeSafe System One) structured decisions: the dispatcher's second opinion
   * and the executors' decision tool. The key stays in the control plane; sandboxes
   * reach Jev only through the gateway. Without a key both features are absent.
   */
  jev: {
    endpoint: string;
    model: string;
    /** Private host file holding TYPESAFE_API_KEY (the environment wins). */
    secretsFile: string;
    timeoutMs: number;
    /** How long a dispatch waits for Jev before deciding without it. */
    dispatchTimeoutMs: number;
    /** Above this route probability Jev's suggestion is the plan and no dispatcher model runs (1 or more: never). */
    directProbability: number;
  };
  /** The decision tool reachable from this runtime's sandbox; set by the decision gateway. */
  decision?: { url: string };
  /** The account's schedule tool reachable from this runtime's sandbox; set by the schedule gateway. */
  schedule?: { url: string };
  /** The account's personal knowledge base, past tasks and standing agreements (taskKb/gateway.ts), reachable from this runtime's sandbox. */
  taskKb?: { url: string };
  /** The image tool on the member gateway (imageTool.ts), when the control plane has a ChatGPT login. */
  image?: { url: string };
  /**
   * An optional knowledge-base MCP server on the host. The control plane holds its
   * bearer token; the owner and the listed members reach it only through the
   * gateway, every other account never sees it. Without a URL the feature is absent.
   */
  kbMcp: {
    backendUrl: string;
    /** Private host file holding KB_MCP_TOKEN (the environment wins). */
    secretsFile: string;
    /** Member usernames granted the knowledge base; the owner always has it. */
    members: string[];
  };
  /** The knowledge-base tools reachable from this runtime's sandbox; set by the knowledge-base gateway. */
  kb?: { url: string };
  /**
   * Home Assistant's MCP Server (Assist API) on the local network. The control
   * plane holds its long-lived token; only the listed accounts reach it, through
   * the gateway. Without a URL the feature is absent.
   */
  haMcp: {
    backendUrl: string;
    /** Private host file holding HA_MCP_TOKEN (the environment wins). */
    secretsFile: string;
    /** Usernames granted Home Assistant (the owner only if listed). */
    accounts: string[];
    /** Recordings and pan/tilt of particular cameras (HaCameras). */
    cameras: Record<string, HaCameraSpec>;
  };
  /** This runtime's Home Assistant URL on the member gateway, when granted (HaGateway). */
  ha?: { url: string };
  /**
   * A network printer (IPP Everywhere) on the local network. Only the listed
   * accounts reach it, through the gateway. Without a URI the feature is absent.
   */
  printing: {
    /** ipp:// or ipps:// printer URI. */
    printerUri: string;
    /** Usernames granted the printer (the owner only if listed). */
    accounts: string[];
  };
  /** This runtime's printer URL on the member gateway, when granted (PrinterGateway). */
  printer?: { url: string };
  /** The owner runtime's operations-figures URL on the member gateway (OpsGateway); never a member's. */
  ops?: { url: string };
  /** The public website's own counts (its GET /api/site/stats) for the operations figures; absent without both a URL and a token. */
  siteStats?: { url: string; token: string } | undefined;
  /**
   * The speech server every account's text to speech uses (ttsTool.ts): its
   * `POST /v1/tts` endpoint. Without a URL the feature is absent.
   */
  speech: { url: string };
  /** This runtime's text-to-speech URL on the member gateway (TtsGateway). */
  tts?: { url: string };
  /** This runtime's URL for its account's Mac (phone, AI's Chrome, terminal) on the member gateway, when it linked a Mac (MacNativeGateway). */
  macNative?: { url: string };
  /** This runtime's URL for its account's iPhone (photos, reminders, calendar) on the member gateway, when it linked an iPhone (IosDeviceGateway). */
  ios?: { url: string };
  /**
   * The execution environments (PA_EXEC_ENVS=1, docs/EXEC-ENVS.md): executors reach every linked device through
   * one server, pa_env, and each turn starts with a brief of what is online, in place of pa_ios and pa_mac_native.
   */
  execEnvs?: boolean;
  /** PA_EXEC_ENVS=owner: only the owner's runtime has them, to try them on real devices before every account gets them. */
  execEnvsOwnerOnly?: boolean;
  /** This runtime's pa_env URL on the member gateway (EnvGateway), when execEnvs is on. */
  env?: { url: string };
  /**
   * The voice gadget's dictation page (src/control/dictation.ts): the keyboard
   * bridge on the host Mac (bin/keyboard-bridge.mjs) types what the gadget heard,
   * after `polishModel` polishes it with the owner's Claude credential. Without a URL
   * the feature is absent.
   */
  keyboardBridge: {
    url: string;
    /** Private host file holding KEYBOARD_BRIDGE_TOKEN. */
    secretsFile: string;
  };
  /**
   * The sandbox nodes (sandboxd) this control plane drives, in order; the first
   * is where existing accounts live. Each node's token is read from `tokensFile`
   * under the node's name, else under PA_SANDBOX_NODE_TOKEN.
   */
  sandboxNodes: { nodes: Array<{ name: string; url: string }>; tokensFile: string };
} {
  const port = envInt("PA_PORT", 4992);
  // The UI edge in front of this process; on loopback the console is opened there.
  const uiPort = envInt("PA_UI_PORT", 4991);
  const bind = envStr("PA_BIND", "127.0.0.1");
  const dataDir = envStr("PA_DATA_DIR", path.join(PROJECT_ROOT, "var"));
  const primaryHost = envStr("PA_PRIMARY_HOST", "agent.personalagent.example").toLowerCase();
  const workspaceHost = envStr("PA_WORKSPACE_HOST", "agent-workspace.personalagent.example").toLowerCase();
  const loopbackHosts = [
    `localhost:${port}`,
    `127.0.0.1:${port}`,
    `[::1]:${port}`,
    `localhost:${uiPort}`,
    "localhost",
    "127.0.0.1",
  ];
  const allowedHosts = [
    ...parseList(envStr("PA_ALLOWED_HOSTS", "")).map((h) => h.toLowerCase()),
    primaryHost,
    workspaceHost,
    // A tunnel may forward the bare host without a port only for the loopback test host.
    ...loopbackHosts,
  ];

  const primaryOrigins = [
    ...parseList(envStr("PA_PRIMARY_ORIGINS", "")),
    `https://${primaryHost}`,
    `http://localhost:${uiPort}`,
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
  ];
  // The companion origin is deliberately NOT the control-plane loopback host:
  // local development uses 127.0.0.1 for the companion and localhost for the
  // control plane, so cross-origin rules behave like production (where the two
  // sites are different hostnames).
  const workspaceOrigins = [
    ...parseList(envStr("PA_WORKSPACE_ORIGINS", "")),
    `https://${workspaceHost}`,
    `http://127.0.0.1:${port}`,
  ];

  // Pinned Codex CLI in the persistent CODEX_HOME volume. One version drives
  // both the install prefix and the binary path so they can never drift apart.
  const sandboxCodexVersion = envStr("PA_SANDBOX_CODEX_VERSION", "0.170.0");
  const sandboxCodexPrefix = envStr("PA_SANDBOX_CODEX_PREFIX", `/home/gem/.codex/tools/codex-${sandboxCodexVersion}`);
  const sandboxCodexBin = envStr(
    "PA_SANDBOX_CODEX_BIN",
    path.posix.join(sandboxCodexPrefix, "node_modules", ".bin", "codex"),
  );
  const claudeCodeVersion = envStr("PA_CLAUDE_CODE_VERSION", "2.1.325");
  const claudeCodePrefix = `/home/gem/.codex/tools/claude-code-${claudeCodeVersion}`;

  return {
    port,
    bind,
    memberModelPort: envInt("PA_MEMBER_MODEL_PORT", 4996),
    dataDir,
    dbPath: envStr("PA_DB_PATH", path.join(dataDir, "personal-agent.sqlite")),
    ownerSecretPath: envStr("PA_OWNER_SECRET_PATH", path.join(dataDir, "owner-secret.txt")),
    gadgetTokenPath: envStr("PA_GADGET_TOKEN_PATH", path.join(dataDir, "gadget-token.env")),
    gadgetUsageUrl: envStr("PA_GADGET_USAGE_URL", ""),
    gadgetFirmwareDir: envStr("PA_GADGET_FIRMWARE_DIR", path.join(dataDir, "gadget-firmware")),
    asrUrl: envStr("PA_ASR_URL", ""),
    polishModel: envStr("PA_DICTATION_MODEL", "claude-sonnet-5-5"),
    polishEffort: envStr("PA_DICTATION_EFFORT", "low"),
    voiceLog: {
      dir: envStr("PA_VOICE_LOG_DIR", path.join(dataDir, "voice-log")),
      users: parseList(envStr("PA_VOICE_LOG_USERS", "")),
      days: Math.max(1, Number(envStr("PA_VOICE_LOG_DAYS", "30")) || 30),
    },
    googleMapsKey: (() => {
      if (envStr("PA_GOOGLE_MAPS_API_KEY").trim()) return envStr("PA_GOOGLE_MAPS_API_KEY").trim();
      // No file (or compose's /dev/null placeholder) leaves the maps on OpenStreetMap.
      const file = envStr("PA_GOOGLE_MAPS_SECRETS_FILE");
      if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return "";
      const secret = readSecretFile(file, "PA_GOOGLE_MAPS_API_KEY");
      if (!secret.ok) throw new Error(secret.reason);
      return secret.value;
    })(),
    openaiApiKey: (() => {
      if (envStr("PA_OPENAI_API_KEY").trim()) return envStr("PA_OPENAI_API_KEY").trim();
      // No file (or compose's /dev/null placeholder) leaves animated GIFs off.
      const file = envStr("PA_OPENAI_SECRETS_FILE");
      if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return "";
      const secret = readSecretFile(file, "PA_OPENAI_API_KEY");
      if (!secret.ok) throw new Error(secret.reason);
      return secret.value;
    })(),
    logDir: path.join(dataDir, "logs"),
    primaryHost,
    legacyPrimaryHost: envStr("PA_LEGACY_PRIMARY_HOST", "").toLowerCase() || undefined,
    workspaceHost,
    allowedHosts,
    primaryOrigins,
    workspaceOrigins,
    allowInsecureLoopbackCookies: envStr("PA_ALLOW_INSECURE_LOOPBACK_COOKIES", "1") === "1",
    // Only enable behind the dedicated Cloudflare tunnel; otherwise XFF/CF headers are spoofable.
    trustCfConnectingIp: envStr("PA_TRUST_CF_CONNECTING_IP", "0") === "1",
    proxyConnectTimeoutMs: envInt("PA_PROXY_CONNECT_TIMEOUT_SECONDS", 30) * 1000,
    sessionTtlMs: envInt("PA_SESSION_TTL_HOURS", 720) * 3600_000,
    sessionIdleRenewMs: envInt("PA_SESSION_RENEW_MINUTES", 60) * 60_000,
    ticketTtlMs: envInt("PA_TICKET_TTL_SECONDS", 60) * 1000,
    loginMaxFailures: envInt("PA_LOGIN_MAX_FAILURES", 5),
    loginWindowMs: envInt("PA_LOGIN_WINDOW_MINUTES", 15) * 60_000,
    loginLockoutMs: envInt("PA_LOGIN_LOCKOUT_MINUTES", 15) * 60_000,
    inviteEmail: /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(envStr("PA_INVITE_EMAIL").trim())
      ? envStr("PA_INVITE_EMAIL").trim()
      : "",
    resendApiKey: (() => {
      if (envStr("PA_RESEND_API_KEY").trim()) return envStr("PA_RESEND_API_KEY").trim();
      // No file (or compose's /dev/null placeholder) leaves registration without an emailed code.
      const file = envStr("PA_RESEND_SECRETS_FILE");
      if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return "";
      const secret = readSecretFile(file, "PA_RESEND_API_KEY");
      if (!secret.ok) throw new Error(secret.reason);
      return secret.value;
    })(),
    mailFrom: envStr("PA_MAIL_FROM").trim() || "noreply@personalagent.example",
    googleClientId: envStr("PA_GOOGLE_CLIENT_ID").trim(),
    googleClientSecret: (() => {
      if (!envStr("PA_GOOGLE_CLIENT_ID").trim()) return "";
      const file = envStr("PA_GOOGLE_SECRETS_FILE");
      if (!file) return envStr("PA_GOOGLE_CLIENT_SECRET");
      const secret = readSecretFile(file, "PA_GOOGLE_CLIENT_SECRET");
      if (!secret.ok) throw new Error(secret.reason);
      return secret.value;
    })(),
    googleRedirectUri: envStr("PA_GOOGLE_REDIRECT_URI", `https://${primaryHost}/api/auth/google/callback`),
    appleClientId: envStr("PA_APPLE_CLIENT_ID", "dev.personalagent.example").trim(),
    apns: {
      keyFile: envStr("PA_APNS_KEY_FILE", path.join(dataDir, "apns.p8")),
      keyId: envStr("PA_APNS_KEY_ID").trim(),
      teamId: envStr("PA_APNS_TEAM_ID").trim(),
      topic: envStr("PA_APNS_TOPIC", "dev.personalagent.example").trim(),
    },
    ownerPassword: envStr("PA_OWNER_PASSWORD", ""),
    // Opt-in operator action: rotate the owner password and rewrite the local secret file.
    ownerPasswordReset: envStr("PA_OWNER_PASSWORD_RESET", "0") === "1",
    execEnvs: ["1", "owner"].includes(envStr("PA_EXEC_ENVS", "0")),
    execEnvsOwnerOnly: envStr("PA_EXEC_ENVS", "0") === "owner",
    sandbox: {
      image: envStr("PA_SANDBOX_IMAGE", "ghcr.io/agent-infra/sandbox:1.11.0"),
      containerName: envStr("PA_SANDBOX_CONTAINER", "pa-sandbox"),
      hostPort: envInt("PA_SANDBOX_PORT", 19081),
      workspaceVolume: envStr("PA_SANDBOX_WORKSPACE_VOLUME", "pa-workspace"),
      codexVolume: envStr("PA_SANDBOX_CODEX_VOLUME", "pa-codex"),
      browserVolume: envStr("PA_SANDBOX_BROWSER_VOLUME", "pa-browser"),
      containerWorkspaceDir: "/home/gem/workspace",
      containerCodexHome: "/home/gem/.codex",
      containerUser: envStr("PA_SANDBOX_USER", "gem"),
      // Chrome requires --no-sandbox inside Docker Desktop's Linux VM (no user-namespace support).
      extraEnv: parseList(envStr("PA_SANDBOX_EXTRA_ENV", "BROWSER_NO_SANDBOX=--no-sandbox")),
      readyTimeoutMs: envInt("PA_SANDBOX_READY_TIMEOUT_SECONDS", 180) * 1000,
      autostart: envStr("PA_SANDBOX_AUTOSTART", "1") === "1",
      // Bound for shell-backed file operations (mkdir/delete) before reporting failure.
      fileOpTimeoutMs: envInt("PA_FILE_OP_TIMEOUT_SECONDS", 30) * 1000,
      // The pinned sandbox image ships an older Codex CLI and must not be upgraded;
      // the agent binary lives in the persistent pa-codex volume
      // instead, so container rebuilds keep it and the version is explicit.
      codexVersion: sandboxCodexVersion,
      codexPrefix: sandboxCodexPrefix,
      codexBin: sandboxCodexBin,
      codexBridge: envStr("PA_CODEX_BRIDGE", "1") === "1",
      releaseWhenIdle: envStr("PA_SANDBOX_RELEASE_IDLE", "1") === "1",
      memberReleaseWhenIdle: envStr("PA_MEMBER_SANDBOX_RELEASE_IDLE", "1") === "1",
      residentMembers: parseList(envStr("PA_RESIDENT_MEMBERS", "")),
      idleMs: Math.max(60_000, envInt("PA_SANDBOX_IDLE_SECONDS", 180) * 1000),
      programIdleMs: Math.max(60_000, envInt("PA_SANDBOX_PROGRAM_IDLE_SECONDS", 900) * 1000),
      coldMs: Math.max(0, envInt("PA_SANDBOX_COLD_SECONDS", 7200) * 1000),
      parkBelowFreeBytes: Math.max(0, envInt("PA_SANDBOX_PARK_BELOW_FREE_MB", 4096)) * 1024 * 1024,
      spare: envStr("PA_SPARE_SANDBOX", "1") === "1",
    },
    documents: {
      // Conversion runs entirely inside the sandbox with fixed argv; the control
      // plane never parses a document itself.
      enabled: envStr("PA_DOCUMENTS_ENABLED", "1") === "1",
      // Lives in the persistent CODEX_HOME volume so a container rebuild keeps
      // the managed scripts (the fixed image is never modified).
      toolDir: envStr("PA_DOC_TOOLS_DIR", path.posix.join(sandboxCodexPrefix, "..", "pa-doc")),
      maxPages: Math.min(50, Math.max(1, envInt("PA_DOC_PREVIEW_MAX_PAGES", 12))),
      timeoutMs: Math.max(5_000, envInt("PA_DOC_TIMEOUT_SECONDS", 120) * 1000),
      cacheMaxBytes: Math.max(0, envInt("PA_DOC_CACHE_MAX_MB", 64) * 1024 * 1024),
      maxConcurrent: Math.min(4, Math.max(1, envInt("PA_DOC_MAX_CONCURRENT", 2))),
      readinessTtlMs: Math.max(1_000, envInt("PA_DOC_READINESS_TTL_SECONDS", 60) * 1000),
      textMaxBytes: Math.max(1024, envInt("PA_DOC_TEXT_MAX_KB", 256) * 1024),
    },
    agent: {
      defaultModel: envStr("PA_DEFAULT_MODEL", "gpt-6-sol"),
      // Only the dispatcher's auxiliary run uses a different model; the main agent
      // stays on PA_DEFAULT_MODEL.
      titleModel: envStr("PA_TITLE_MODEL", "gpt-6.2-sol"),
      // At most three main turns run at once across different conversations; a
      // fourth conversation waits in FIFO order for a slot to free. One
      // conversation still runs at most one turn at a time. The env value is
      // clamped to 1..3 so operators cannot exceed the reviewed concurrency cap.
      maxConcurrentTurns: Math.min(3, Math.max(1, envInt("PA_MAX_CONCURRENT_TURNS", 3))),
      // Ask Codex for a model-generated reasoning *summary* rather than raw
      // chain-of-thought; `concise` keeps the UI rows short and non-empty only
      // when there is real summary text.
      reasoningSummary: envEnum("PA_REASONING_SUMMARY", ["none", "auto", "concise", "detailed"], "concise"),
      dailyFeed: envStr("PA_DAILY_FEED", "1") === "1",
    },
    hostCodex: {
      enabled: envStr("PA_HOST_CODEX", "on") !== "off",
      bin: envStr("PA_HOST_CODEX_BIN", "codex"),
      home: envStr("PA_HOST_CODEX_HOME", path.join(os.homedir(), ".codex")),
      tokenRefreshSkewMs: envInt("PA_HOST_TOKEN_SKEW_HOURS", 6) * 3600_000,
      requestTimeoutMs: envInt("PA_HOST_CODEX_TIMEOUT_SECONDS", 10) * 1000,
      chatgptUrl: envStr("PA_CHATGPT_CODEX_URL", "https://chatgpt.com/backend-api/codex"),
    },
    browser: {
      enabled: envStr("PA_BROWSER_LIFECYCLE", "1") === "1",
      // Releasing an idle browser meant stopping Chromium and carrying logins over
      // in a snapshot; failed restores dropped them. Keep it resident unless asked.
      releaseWhenIdle: envStr("PA_BROWSER_RELEASE_IDLE", "1") === "1",
      memberReleaseWhenIdle: envStr("PA_MEMBER_BROWSER_RELEASE_IDLE", "1") === "1",
      timezone: envStr("PA_BROWSER_TIMEZONE", "America/Los_Angeles"),
      // Chromium 154 for Ubuntu 22.04 arm64 from the xtradeb PPA (a regular build: Cloudflare stalls
      // Chrome for Testing, and Google ships no arm64 Chrome), plus the two Ubuntu libraries it needs
      // that the image lacks. Override with comma-separated `url#sha256` entries.
      build:
        envStr("PA_BROWSER_BUILD", "on") === "off"
          ? null
          : {
              packages: envStr(
                "PA_BROWSER_BUILD_PACKAGES",
                [
                  "https://launchpad.net/~xtradeb/+archive/ubuntu/apps/+files/chromium_154.0.8037.57-1xtradeb1.2204.1_arm64.deb#f1baa0efd51730e88e47ec10f020a03d0af071e5c0410a8ea66847e6390b2e33",
                  "https://launchpad.net/~xtradeb/+archive/ubuntu/apps/+files/chromium-common_154.0.8037.57-1xtradeb1.2204.1_arm64.deb#7f9084c52d7b511540a7d21c1b208a5cfe4ae08d74bfd0a40ecaad60cfc157fe",
                  "https://launchpad.net/ubuntu/+archive/primary/+files/libopenh264-6_2.2.0+dfsg-2_arm64.deb#7c954033634a7c8980e1d6179afcd4a0edd1924a020caa46628386e8c77d75aa",
                  "https://launchpad.net/ubuntu/+archive/primary/+files/libxnvctrl0_510.47.03-0ubuntu1.22.04.1_arm64.deb#2dd5ef51664f355fd28d6264ca63102fe507c65bcd74c27c8b07f432c98bf618",
                ].join(","),
              )
                .split(",")
                .map((entry) => {
                  const [url = "", sha256 = ""] = entry.trim().split("#");
                  return { url, sha256 };
                }),
              arch: envStr("PA_BROWSER_BUILD_ARCH", "aarch64"),
            },
      // A 180 s default keeps a browser that nobody is looking at from
      // holding hundreds of MB of renderer memory; the floor stops a
      // misconfiguration from thrashing the browser on every navigation.
      idleMs: Math.max(30_000, envInt("PA_BROWSER_IDLE_SECONDS", 180) * 1000),
      viewerTtlMs: Math.max(10_000, envInt("PA_BROWSER_VIEWER_TTL_SECONDS", 60) * 1000),
      toolDir: envStr("PA_BROWSER_TOOL_DIR", "/opt/pa-browser"),
      snapshotPath: envStr(
        "PA_BROWSER_SNAPSHOT_PATH",
        path.posix.join(sandboxCodexPrefix, "..", "pa-browser", "browser-snapshot.json"),
      ),
      helperTimeoutMs: Math.max(5_000, envInt("PA_BROWSER_HELPER_TIMEOUT_SECONDS", 45) * 1000),
      wakeTimeoutMs: Math.max(5_000, envInt("PA_BROWSER_WAKE_TIMEOUT_SECONDS", 90) * 1000),
      stopTimeoutMs: Math.max(5_000, envInt("PA_BROWSER_STOP_TIMEOUT_SECONDS", 30) * 1000),
      // Default `block`: a browser that holds typed-but-unsubmitted input is
      // never released, so no user-visible work can be lost by accident.
      dirtyInputPolicy: envEnum("PA_BROWSER_DIRTY_INPUT_POLICY", ["block", "warn"] as const, "block"),
      dirtyInputGraceMs: Math.max(0, envInt("PA_BROWSER_DIRTY_INPUT_GRACE_SECONDS", 1800) * 1000),
      keepAliveMs: Math.max(60_000, envInt("PA_BROWSER_KEEP_ALIVE_SECONDS", 7200) * 1000),
    },
    // Only member runtimes use it: the member gateway fills it in for each one.
    bridge: {
      enabled: "off",
      baseUrl: "",
      models: [],
      providerId: "pa_gateway",
      secretsFile: "",
      envKey: "PA_MEMBER_MODEL_TOKEN",
    },
    // Without a credential the harness simply does not appear, and Codex stays the only executor.
    claudeCode: {
      enabled: envStr("PA_CLAUDE_CODE_ENABLED", "auto"),
      version: claudeCodeVersion,
      prefix: claudeCodePrefix,
      bin: path.posix.join(claudeCodePrefix, "node_modules", ".bin", "claude"),
      configDir: envStr("PA_CLAUDE_CODE_CONFIG_DIR", "/home/gem/.codex/claude-code-home"),
      secretsFile: envStr(
        "PA_CLAUDE_CODE_SECRETS_FILE",
        path.join(os.homedir(), ".config", "personal-agent", "claude-code.env"),
      ),
      auxModel: envStr("PA_CLAUDE_CODE_AUX_MODEL", "claude-sonnet-5-5"),
      apiBaseUrl: envStr("PA_ANTHROPIC_API_BASE_URL", "https://api.anthropic.com"),
    },
    jev: {
      endpoint: envStr("PA_JEV_ENDPOINT", "https://api.typesafe.ai/v1/systemone"),
      model: envStr("PA_JEV_MODEL", "jev-latest"),
      secretsFile: envStr("PA_JEV_SECRETS_FILE", path.join(os.homedir(), ".config", "personal-agent", "jev.env")),
      timeoutMs: Math.max(5_000, envInt("PA_JEV_TIMEOUT_SECONDS", 30) * 1000),
      dispatchTimeoutMs: Math.max(2_000, envInt("PA_JEV_DISPATCH_TIMEOUT_SECONDS", 15) * 1000),
      directProbability: Number(process.env.PA_JEV_DIRECT_PROBABILITY ?? "") || 0.9,
    },
    kbMcp: {
      backendUrl: envStr("PA_KB_MCP_URL", ""),
      secretsFile: envStr("PA_KB_MCP_SECRETS_FILE", path.join(os.homedir(), ".config", "personal-agent", "kb-mcp.env")),
      members: parseList(envStr("PA_KB_MCP_MEMBERS", "")),
    },
    siteStats:
      envStr("PA_SITE_STATS_URL", "") && envStr("PA_SITE_STATS_TOKEN", "")
        ? { url: envStr("PA_SITE_STATS_URL", ""), token: envStr("PA_SITE_STATS_TOKEN", "") }
        : undefined,
    haMcp: {
      backendUrl: envStr("PA_HA_MCP_URL", ""),
      secretsFile: envStr("PA_HA_MCP_SECRETS_FILE", path.join(os.homedir(), ".config", "personal-agent", "ha-mcp.env")),
      accounts: parseList(envStr("PA_HA_MCP_ACCOUNTS", "")),
      cameras: parseCameras(envStr("PA_HA_CAMERAS", "")),
    },
    printing: {
      printerUri: envStr("PA_PRINTER_URI", ""),
      accounts: parseList(envStr("PA_PRINTER_ACCOUNTS", "")),
    },
    speech: { url: envStr("PA_TTS_URL", "") },
    keyboardBridge: {
      url: envStr("PA_KEYBOARD_BRIDGE_URL", "").replace(/\/+$/, ""),
      secretsFile: envStr(
        "PA_KEYBOARD_BRIDGE_SECRETS_FILE",
        path.join(os.homedir(), ".config", "personal-agent", "keyboard-bridge.env"),
      ),
    },
    sandboxNodes: {
      nodes: parseList(envStr("PA_SANDBOX_NODES", "local=http://127.0.0.1:4994")).map((entry) => {
        const at = entry.indexOf("=");
        return at > 0
          ? { name: entry.slice(0, at).trim(), url: entry.slice(at + 1).trim() }
          : { name: "local", url: entry };
      }),
      tokensFile: envStr("PA_SANDBOX_NODE_TOKENS_FILE", path.join(dataDir, "sandbox-node.env")),
    },
  };
}

export function ensureDataDirs(cfg: Config): void {
  for (const dir of [cfg.dataDir, cfg.logDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
