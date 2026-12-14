export interface AgentEvent {
  id: number;
  type: string;
  turnId: string | null;
  createdAt: number;
  payload: Record<string, unknown>;
}

export interface Conversation {
  id: string;
  title: string;
  codex_thread_id: string | null;
  model: string | null;
  cwd: string | null;
  status: string;
  archived: number;
  created_at: number;
  updated_at: number;
  turnCount?: number;
}

export interface Turn {
  id: string;
  conversation_id: string;
  status: string;
  codex_turn_id: string | null;
  input_text: string;
  attachments_json: string;
  error: string | null;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
}

export interface ApprovalRequest {
  id: string;
  conversation_id: string;
  turn_id: string | null;
  codex_request_id: string;
  method: string;
  payload: Record<string, unknown>;
  status: string;
  created_at: number;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  reasoningEfforts: string[];
  defaultReasoningEffort: string | null;
  inputModalities: string[];
  /** Codex provider for this model; null/absent means the ChatGPT account. */
  modelProvider?: string | null;
}

/**
 * Unified owner settings applied to every later message. `null` means "use the
 * configured default model" (model) or Auto (effort: picked per task, else the model's default).
 */
export interface AgentSettings {
  model: string | null;
  effort: string | null;
}

/** One model as the settings page needs it to validate an effort choice. */
export interface SettingsModel {
  id: string;
  displayName: string;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort: string | null;
  /** Present for catalog entries that are not plain ChatGPT models. */
  inputModalities?: string[];
  modelProvider?: string | null;
}

export interface SettingsResponse {
  settings: AgentSettings;
  defaultModel: string;
  models: SettingsModel[];
  /**
   * Whether the stored model is still offered by the catalog. `null` when the
   * catalog is unknown, so the UI must not claim it is unusable.
   */
  savedModelAvailable: boolean | null;
}

export interface StatusResponse {
  agent: {
    sessionReady: boolean;
    account: { email: string | null; planType: string | null; type: string } | null;
    activeTurnId: string | null;
    activeConversationId: string | null;
    activeTurns?: Array<{
      conversationId: string;
      turnId: string;
      codexTurnId: string | null;
      threadId: string | null;
    }>;
    capacity?: number;
    queuedTurns: number;
    lastError: string | null;
  };
  hostAuth: {
    ok: boolean;
    authMethod: string | null;
    email: string | null;
    planType: string | null;
    error: string | null;
    expiresAt: number | null;
  };
  sandbox: {
    name: string;
    running: boolean;
    healthy: boolean;
    image: string | null;
    managed: boolean;
    setupError?: string | null;
    idle?: "parking" | "parked" | "waking" | null;
  };
  workspaceOrigin: string;
}

export interface CapabilityGroup {
  id: string;
  title: string;
  description: string;
  surfaces: Array<{ label: string; path: string; kind: "page" | "api" }>;
  endpoints: Array<{ method: string; path: string; summary: string }>;
  available: boolean | null;
  note?: string;
}

export interface CapabilitiesResponse {
  inventory: {
    generatedAt: number;
    sandboxVersion: string | null;
    groups: CapabilityGroup[];
    openApiPathCount: number | null;
  };
  mcpServers: string[];
  skills: Array<{ name: string; description?: string }>;
  jupyter: unknown;
  code: unknown;
  workspaceOrigin: string;
}

export interface Attachment {
  path: string;
  name: string;
  kind: "image" | "file";
  size: number;
}

export interface FileEntry {
  name: string;
  path: string;
  is_directory: boolean;
  size: number | null;
  modified_time: string | null;
  extension: string;
}

/** Tool readiness reported by the sandbox document service. */
export interface DocumentReadiness {
  enabled: boolean;
  ready: boolean;
  previewReady: boolean;
  authoringReady: boolean;
  version: string | null;
  tools: Record<string, boolean>;
  python: Record<string, boolean>;
  missing: string[];
  error: string | null;
  checkedAt: number;
}

/** Preview metadata for one workspace document (page count, truncation, size). */
export interface DocumentInfo {
  path: string;
  kind: string;
  size: number;
  renderable: boolean;
  textPreviewable: boolean;
}

export interface DocumentRender {
  path: string;
  kind: string;
  pageCount: number;
  totalPages: number;
  truncated: boolean;
  size: number;
}

export interface Task {
  waitReason?: { label: string; message: string } | null;
  /** The id the console sent it under (matches a message shown before the server answered). */
  clientMessageId?: string;
  clarification?: string | null;
  /** Answers to tap for a pending question. */
  options?: string[] | null;
  /** A form to fill in instead (several answers at once), sent back as one reply. */
  form?: import("../../common/form").FormSpec | null;
  description?: string | null;
  /** What its executor has said so far in the current run (shown on the card while it works). */
  messages?: string[];
  mergedInto?: string | null;
  mergedTitle?: string | null;
  revision: number;
  id: string;
  title: string;
  text: string;
  conversationId: string;
  status: string;
  result: string | null;
  error: string | null;
  attachments: Attachment[];
  relatedTaskId: string | null;
  relatedTaskTitle?: string | null;
  /** A scheduled run that finished with nothing to tell the person: left out of the feed. */
  quiet?: boolean;
  dependencies: string[];
  approvals: number;
  createdAt: number;
  startedAt?: number | null;
  completedAt: number | null;
  /** Present when the task has browser tabs: its agent's tabs, a request for you, or you in control. */
  /** `last`: the page its browser last showed, kept once the tab was closed (it can be opened again). */
  browser?: {
    tabs: number;
    request: string | null;
    human: boolean;
    last?: { url: string; title: string; at: number; shot: boolean };
  };
  /** The task's agent used the account's phone (its card shows the phone). */
  phone?: boolean;
  /** The page its agent works in on the account's own Chrome (a linked Mac), and who drives it. */
  userBrowser?: UserBrowserState;
  /** Set on a run a schedule started (nobody typed it then). */
  schedule?: {
    id: string;
    title: string;
    rule: string;
    builtin?: string;
    /** On the run after which the schedule paused itself: how many runs in a row did not finish. */ autoPaused?: number;
  } | null;
  /** A message from the people running this deployment, not something the person typed. */
  support?: boolean;
  /** Sent by handing the browser back to a task waiting for you (it carried on by itself), not something the person typed. */
  handBack?: boolean;
}

/** Who may use a sharepage table: only the owner, everyone reads, or everyone reads and writes. */
export type SharepagePermission = "private" | "read-public" | "public" | "signed-in" | "per-user";
export interface SharepageTable {
  name: string;
  permission: SharepagePermission;
  records: number;
  bytes: number;
  createdAt: number;
  updatedAt: number;
}
/** A published sharepage (a public page, a mini app when it has tables). */
export interface Sharepage {
  name: string;
  title: string;
  url: string;
  files: number;
  bytes: number;
  updatedAt: number;
  /** The collaborator who published this version; null when the owner did. */ updatedBy: string | null;
  /** How many other people's agents may maintain it. */ collaborators: number;
  tables: SharepageTable[];
  /** When its cover was rendered; null without one. */ cover: number | null;
  /** The earlier version this one was restored from; null when it was published. */ restoredFrom?: number | null;
  /** When the owner took it offline (nobody else reaches it); null while online. */ offlineAt?: number | null;
}
/** A version of a sharepage that a later publish replaced (`at` is its time). */
export interface SharepageVersion {
  at: number;
  title: string;
  files: number;
  bytes: number;
  updatedBy: string | null;
  restoredFrom: number | null;
}
/** What a person tells about themselves (settings → profile); every field may be empty. */
export interface Profile {
  nickname: string;
  preferredName: string;
  location: string;
  language: string;
  occupation: string;
  interests: string;
  notes: string;
}
/** The profile, and whether the first step after registering (filling it in) is still ahead. */
export interface ProfileState {
  profile: Profile;
  onboarding: boolean;
}
/** Someone else's agent the owner lets maintain a sharepage (its token is only ever in the invitation). */
export interface SharepageCollaborator {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}
/** Someone signed in to a sharepage, as pages know them: their account's public id and nickname. */
export interface SharepageVisitor {
  id: string;
  name: string;
}
/** `by`: the signed-in visitor who wrote the record. */
export interface SharepageRecord {
  key: string;
  value: unknown;
  createdAt: number;
  updatedAt: number;
  by?: SharepageVisitor;
}
/** What signing in to someone's sharepage shows: the page, and (signed in) the account it would know. */
export interface SharepageSsoPage {
  title: string;
  owner: string;
  url: string;
  cancelUrl: string;
  account: SharepageVisitor | null;
}

/** A reply of the main session that names workspace files (the files page). */
export interface FileMessage {
  /** The task to open for it. */
  taskId: string;
  title: string;
  createdAt: number;
  completedAt: number | null;
  result: string;
}

/** When a schedule runs (the control plane's ScheduleSpec). */
export interface ScheduleSpec {
  kind: "once" | "daily" | "weekly" | "monthly" | "interval" | "dates";
  at?: string;
  /** Several "HH:MM" a day (daily, weekly, monthly). */
  times?: string[];
  /** Irregular "YYYY-MM-DD HH:MM" moments (dates). */
  dates?: string[];
  date?: string;
  weekdays?: number[];
  monthDay?: number;
  everyMinutes?: number;
  maxRuns?: number | null;
  until?: string | null;
}

/** A scheduled or recurring task, created by asking in the main session. */
export interface Schedule {
  id: string;
  title: string;
  instruction: string;
  rule: string;
  /** The rule itself, for editing. */
  spec: ScheduleSpec;
  needsBrowser: boolean;
  status: "active" | "paused" | "done";
  timezone: string;
  nextRunAt: number | null;
  nextRunText: string | null;
  lastRunAt: number | null;
  lastTask: { id: string; status: string } | null;
  runCount: number;
  createdAt: number;
  /** A script checked in the sandbox before each due run; the run starts only when it exits 0. */
  condition?: { language: "bash" | "python" | "node"; code: string } | null;
  /** How the condition's last check went. */
  lastCheck?: {
    at: number;
    result: "fired" | "skipped" | "error";
    error?: "timeout" | "exit" | "unavailable";
    exitCode?: number;
    output?: string;
  } | null;
  /** How many of its latest runs in a row ended unfinished. */
  failures?: number;
  /** "failures" when it paused itself after too many unfinished runs in a row. */
  pausedFor?: string | null;
  /** Set on a schedule every account gets (the daily feed): it can be paused, not deleted. */
  builtin?: string | null;
  /** The daily feed only: whether the person worded its instruction, and what it keeps in mind. */
  feed?: {
    customized: boolean;
    memory: Array<{ id: string; kind: "care" | "avoid" | "note"; text: string; source: "user" | "feed" }>;
  };
}

/** One browser tab a task created, as the tab record keeps it. */
/** One page open in the workspace browser, as the tab overview shows it. */
export interface OverviewPage {
  target: string;
  title: string;
  url: string;
  tab: string | null;
  /** A task's tab, the person's own, or a page nobody owns (null). */
  owner: "task" | "person" | null;
  task: string | null;
  holder: "ai" | "human" | null;
  /** The page kept on top of the desktop right now. */
  front: boolean;
  /** Whether the person may close it here: any page but one a running task's agent works in. */
  closable?: boolean;
}

export interface TaskTab {
  id: string;
  title: string;
  url: string;
  lastUsed: number;
  finishedAt: number | null;
  holder: "ai" | "human";
  /** The agent waits for the person; `kind: "login"` is a sign-in the password vault can answer. */
  request: { reason: string; at: number; kind?: "login"; site?: string } | null;
}

/** Sign-in steps the agent wrote for a site and the vault keeps (counts only; the steps stay on the server). */
export interface VaultScript {
  site: string;
  steps: number;
  successes: number;
  failures: number;
  lastNote: string | null;
  updatedAt: number;
}

/** An account saved in the password vault. The password is fetched only when the person asks to see it. */
export interface VaultEntry {
  id: string;
  site: string;
  /** Google: no password; the agent uses the site's Google button (with `username` as the Google account, if any). */
  method: "password" | "google";
  username: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

/** How well the dispatcher finds past tasks (see src/control/tasks/recall.ts). */
/** A one-time register code (owner settings). */
export interface Invite {
  code: string;
  note: string;
  createdAt: number;
  usedAt: number | null;
  usedBy: string | null;
  revokedAt: number | null;
}

/** A Mac this account linked to hand its phones to the agent (the Mac app dials in with the link's token). */
export interface DeviceLink {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  online: boolean;
}

export interface RecallStats {
  days: number;
  dispatches: number;
  failed: number;
  repaired: number;
  withRecall: number;
  avgRecalled: number;
  searchRate: number;
  avgRounds: number;
  chosen: number;
  chosenFromRecall: number;
  labelled: number;
  recallAtCap: number | null;
  mrr: number | null;
  cap: number;
  avgLatencyMs: number;
  p90PromptChars: number;
}

/** Owner debug: how one message was dispatched, step by step. */
export type DispatchStep =
  | { kind: "context"; at: number; timeline: string; candidates: number }
  | {
      kind: "jev";
      at: number;
      criteria: Record<string, string>;
      result?: {
        choice: string;
        probabilities: Record<string, number>;
        confident: boolean;
        latencyMs: number;
        scores?: Record<string, number>;
        suggestion?: { kind: string; taskId: string | null; probability: number };
      };
      error?: string;
    }
  | {
      kind: "timing";
      at: number;
      round: number;
      timing: {
        model?: string;
        effort?: string;
        queueMs?: number;
        contextMs?: number;
        jevMs?: number;
        sandboxMs?: number;
        connectionMs?: number;
        threadStartMs?: number;
        turnStartMs?: number;
        firstTextMs?: number;
        finishMs?: number;
        classifierMs?: number;
        totalMs?: number;
        attempts?: number;
      };
    }
  | { kind: "ask"; at: number; round: number; prompt: string; answer: string | null; correction?: string }
  | { kind: "plan"; at: number; plan: Record<string, unknown>; repairs: string[] }
  | { kind: "failed"; at: number; reason: string }
  | {
      kind: "effort";
      at: number;
      decision: {
        effort: string | null;
        source: "jev" | "fallback";
        levels: string[];
        answer?: { choice: string; probabilities: Record<string, number> };
        error?: string;
      };
    };

export interface DispatchLogEntry {
  at: number;
  latencyMs: number;
  rounds: number;
  promptChars: number;
  failed: boolean;
  failReason: string | null;
  repairs: string[];
  candidates: Array<{ id: string; source: string; rank?: number; score?: number; title: string | null }>;
  searches: string[];
  chosen: { related: string[]; appendTo: string | null; resume?: string | null };
  jev:
    | {
        choice: string;
        probability: number;
        confident: boolean;
        latencyMs: number;
        scores?: Record<string, number>;
        suggestion?: { kind: string; taskId: string | null; probability: number };
      }
    | { error: string }
    | null;
  steps: DispatchStep[];
}

export interface DispatchLog {
  task: { id: string; title: string; text: string; status: string };
  entries: DispatchLogEntry[];
}

/** A task's page on the account's own Chrome, as its card shows it. */
/** The terminal on the account's Mac (GET /api/mac-shell/status): no Mac linked, away, its app too old, or what the Mac says. */
export type MacShellStatus =
  { state: "unlinked" | "offline" | "outdated" } | { state: "ready"; enabled: boolean; tmux: boolean };

/** One page of the AI's Chrome on the account's Mac, as the workspace's Mac browser lists it. */
export interface MacBrowserPage {
  id: number;
  title: string;
  url: string;
  /** Opened by the person here ("you"), worked in by a task ("task"), or neither (a popup, say). */
  owner: "you" | "task" | "none";
  /** Who drives a task's page (the person once they took it over). */
  holder: "ai" | "human" | null;
  task: { id: string; title: string } | null;
}

export interface UserBrowserState {
  page: boolean;
  title: string;
  url: string;
  holder: "ai" | "human";
  /** What the agent asked the person to do there, while it waits. */
  request: string | null;
}

/** The personal knowledge base (`/api/knowledge`): what the knowledge keeper has sorted out of finished tasks. */
export type KnowledgeKind = "entity" | "topic" | "procedure" | "fact";
export interface KnowledgeDomain {
  name: string;
  description: string;
  nodes: number;
}
export interface KnowledgeNodeSummary {
  id: string;
  kind: KnowledgeKind;
  domain: string;
  title: string;
  summary: string;
  /** How many claims it holds. */
  claims: number;
  /** Whether it has a quick-reference page. */
  wiki: boolean;
  /** Corrections waiting for the keeper. */
  flagged: number;
  /** Day of the last change, YYYY-MM-DD. */
  updated: string;
}
export interface KnowledgeOverview {
  enabled: boolean;
  domains: KnowledgeDomain[];
  nodes: KnowledgeNodeSummary[];
  pending: number;
}
export interface KnowledgeSource {
  id: string;
  task: string;
  path: string | null;
  url: string | null;
  excerpt: string;
  captured: string;
  /** task, or in a shared library also manual (a member's own words) or url. */
  kind?: string;
  /** In a shared library: who it came from, and whether that is this account (only then is the task theirs to open). */
  from?: string | null;
  mine?: boolean;
}
export interface KnowledgeClaim {
  id: string;
  text: string;
  certainty: "user_said" | "observed" | "inferred";
  volatility: "stable" | "changes";
  recheck: boolean;
  status: "active" | "superseded";
  supersededBy: string | null;
  sources: KnowledgeSource[];
}
export interface KnowledgeNode {
  id: string;
  kind: KnowledgeKind;
  domain: string;
  title: string;
  summary: string;
  status: string;
  updated: string;
  reads: number;
  claims: KnowledgeClaim[];
  links: { rel: string; direction: "out" | "in"; node: string; title: string }[];
  pendingCorrections: { packet: string; type: string; text: string; task: string | null; at: string }[];
  wiki: string | null;
  sourceTasks: Record<string, string | null>;
}

/** Shared knowledge bases (`/api/knowledge/libraries`, docs/SHARED-KB.md): libraries kept with other people. */
export interface KbLibraryRef {
  id: string;
  name: string;
  admin: boolean;
}
export interface KbRulePresets {
  family: string;
  project: string;
  blank: string;
}
export interface KbMember {
  id: string;
  username: string;
  joinedAt: number;
}
export interface KbLibraryOverview {
  library: {
    id: string;
    name: string;
    admin: boolean;
    adminName: string;
    members: KbMember[];
    rules: { version: number; text: string; by: string | null; at: number };
  };
  domains: KnowledgeDomain[];
  nodes: KnowledgeNodeSummary[];
  pending: number;
}
export interface KbInvite {
  id: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  uses: number;
}
export interface KbInvitePreview {
  library: string;
  name: string;
  inviter: string;
  member: boolean;
  members: number;
}
export interface KbRuleVersion {
  version: number;
  text: string;
  by: string;
  at: number;
  restoredFrom: number | null;
}
export interface KbChange {
  id: number;
  by: string;
  kind: "maintainer" | "edit" | "undo" | "restore";
  summary: string;
  undoes: number | null;
  at: number;
  rows: number;
  undone: boolean;
}
