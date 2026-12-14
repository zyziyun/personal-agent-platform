import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID } from "./auth/owner.js";

export type Db = DatabaseSync;

export const SCHEMA_VERSION = 1;

/** The domain of the hidden placeholder email given to accounts that have no email of their own. */
export const PLACEHOLDER_EMAIL_DOMAIN = "personalagent.example";

/** A random version-4 UUID, made by SQLite itself (so a trigger can give one to every new row). */
const UUID_SQL =
  "lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))";

/**
 * A knowledge base's tables (docs/TASK-KB.md): in every account's database for its personal
 * library, and the same in each shared library's own file (docs/SHARED-KB.md), where
 * `owner_id` holds the library's id. Only the control plane's kernel writes them.
 */
export const KB_SCHEMA = `
-- The account's personal knowledge base (docs/TASK-KB.md): a graph distilled from its
-- tasks. Only the control plane's kernel writes it (src/control/taskKb/kernel.ts), from
-- the knowledge maintainer's answers; executors read it and send proposals (kb_packets).
CREATE TABLE IF NOT EXISTS kb_domains (
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, name)
);
CREATE TABLE IF NOT EXISTS kb_nodes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('entity','topic','procedure','fact')),
  domain TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','retired')),
  superseded_by TEXT,
  wiki_md TEXT,
  wiki_draft TEXT,
  wiki_at INTEGER,
  reads INTEGER NOT NULL DEFAULT 0,
  last_read_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_nodes_owner ON kb_nodes(owner_id, status, domain);
CREATE TABLE IF NOT EXISTS kb_claims (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES kb_nodes(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  certainty TEXT NOT NULL CHECK (certainty IN ('user_said','observed','inferred')),
  volatility TEXT NOT NULL DEFAULT 'stable' CHECK (volatility IN ('stable','changes')),
  verify_after INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','retired')),
  superseded_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_claims_node ON kb_claims(node_id, status);
CREATE TABLE IF NOT EXISTS kb_edges (
  id TEXT PRIMARY KEY,
  src TEXT NOT NULL REFERENCES kb_nodes(id) ON DELETE CASCADE,
  dst TEXT NOT NULL REFERENCES kb_nodes(id) ON DELETE CASCADE,
  rel TEXT NOT NULL CHECK (rel IN ('about','part_of','uses','related_to','supersedes','contradicts')),
  created_at INTEGER NOT NULL,
  UNIQUE (src, dst, rel)
);
CREATE INDEX IF NOT EXISTS idx_kb_edges_dst ON kb_edges(dst);
CREATE TABLE IF NOT EXISTS kb_sources (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  path TEXT,
  url TEXT,
  sha256 TEXT,
  excerpt TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'task',
  contributor TEXT
);
CREATE TABLE IF NOT EXISTS kb_cites (
  item_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES kb_sources(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, source_id)
);
CREATE INDEX IF NOT EXISTS idx_kb_cites_source ON kb_cites(source_id);
CREATE TABLE IF NOT EXISTS kb_packets (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('extract','propose')),
  type TEXT,
  task_id TEXT,
  target TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','merged','rejected','failed')),
  note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_kb_packets_status ON kb_packets(owner_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_kb_packets_target ON kb_packets(target) WHERE target IS NOT NULL;
CREATE TABLE IF NOT EXISTS kb_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  packets TEXT NOT NULL DEFAULT '',
  object_id TEXT NOT NULL,
  op TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS kb_search USING fts5(node_id UNINDEXED, owner_id UNINDEXED, title, body);
`;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS owners (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_params TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  kind TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  parent_session_id TEXT,
  prev_token_hash TEXT,
  prev_valid_until INTEGER,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_prev ON sessions(prev_token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);

CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT REFERENCES owners(id),
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS login_failures (
  ip TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  locked_until INTEGER
);

-- The emailed code a password registration must give back (src/control/auth/signupCode.ts); only its salted hash is kept.
CREATE TABLE IF NOT EXISTS signup_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

-- The emailed code an account gives back to bind an email or change its password (src/control/auth/accountCode.ts); only its salted hash is kept.
CREATE TABLE IF NOT EXISTS account_codes (
  owner_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('bind','password')),
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, purpose)
);

-- Google subjects are stable identifiers; email never links or promotes an account.
-- A Mac running the app, linked by its account to offer its USB phones (device tokens are stored hashed).
CREATE TABLE IF NOT EXISTS device_links (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_links_owner ON device_links(owner_id);
CREATE TABLE IF NOT EXISTS google_identities (
  subject TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL UNIQUE REFERENCES owners(id),
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Short-lived authorization state, not an application session. No Google access/refresh tokens.
CREATE TABLE IF NOT EXISTS google_login_flows (
  state_hash TEXT PRIMARY KEY,
  client_hash TEXT NOT NULL UNIQUE,
  browser_hash TEXT,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  native INTEGER NOT NULL,
  status TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  subject TEXT,
  email TEXT,
  ticket_hash TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS apple_identities (
  subject TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL UNIQUE REFERENCES owners(id),
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- A Sign in with Apple attempt from the iOS app: its nonce, then the verified identity. No Apple tokens.
CREATE TABLE IF NOT EXISTS apple_login_flows (
  client_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  subject TEXT,
  email TEXT
);

-- What a person tells about themselves (src/control/profile.ts): every field optional. onboarding is 1
-- from registration until they save or skip the first step. The executor reads a copy kept in the
-- account's knowledge base, never this.
CREATE TABLE IF NOT EXISTS profiles (
  owner_id TEXT PRIMARY KEY REFERENCES owners(id) ON DELETE CASCADE,
  nickname TEXT NOT NULL DEFAULT '',
  preferred_name TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  occupation TEXT NOT NULL DEFAULT '',
  interests TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  onboarding INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Requests are reviewed by the operator, never executed as agent instructions.
CREATE TABLE IF NOT EXISTS support_requests (
  id TEXT PRIMARY KEY,
  owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('content','deletion','privacy')),
  email TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  task_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  decision TEXT,
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_support_owner ON support_requests(owner_id,created_at);

-- A person's 👍 / 👎 on one AI reply (src/control/feedback.ts); read by the owner, never by an agent.
CREATE TABLE IF NOT EXISTS message_feedback (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  rating TEXT NOT NULL CHECK(rating IN ('up','down')),
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_feedback_updated ON message_feedback(updated_at);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  codex_thread_id TEXT,
  model TEXT,
  model_provider TEXT,
  cwd TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_owner ON conversations(owner_id, archived, updated_at);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  client_message_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  codex_turn_id TEXT,
  input_text TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  browser_required INTEGER NOT NULL DEFAULT 1,
  model TEXT,
  effort TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_turns_conv ON turns(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_turns_status ON turns(status);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  turn_id TEXT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_conv ON events(conversation_id, id);

CREATE TABLE IF NOT EXISTS server_requests (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  turn_id TEXT,
  codex_request_id TEXT NOT NULL,
  method TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  response TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_server_requests_pending ON server_requests(status, conversation_id);

CREATE TABLE IF NOT EXISTS workspace_tickets (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  ip TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  client_message_id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
  execution_conversation_id TEXT REFERENCES conversations(id),
  turn_id TEXT,
  title TEXT NOT NULL,
  input_text TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  related_task_id TEXT REFERENCES tasks(id),
  merged_into TEXT REFERENCES tasks(id),
  status TEXT NOT NULL DEFAULT 'planning',
  plan_json TEXT,
  model TEXT,
  effort TEXT,
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);

-- The password vault: accounts the agent may sign in with; secret is AES-256-GCM, its key is not in this file.
CREATE TABLE IF NOT EXISTS vault_entries (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  site TEXT NOT NULL,
  username TEXT NOT NULL,
  secret TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'password' CHECK (method IN ('password','google')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER
);

-- Sign-in steps that worked on a site (written by the agent, with placeholders, never values), and how they fared since.
CREATE TABLE IF NOT EXISTS vault_scripts (
  owner_id TEXT NOT NULL,
  site TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  start_url TEXT NOT NULL,
  successes INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_note TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, site)
);

-- Scheduled and recurring tasks: each due run starts a task (tasks.schedule_id).
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  timezone TEXT NOT NULL,
  resources_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','done')),
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_task_id TEXT,
  run_count INTEGER NOT NULL DEFAULT 0,
  source_task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(status, next_run_at);

-- What each daily feed run covered, so later runs can drop topics the person stopped caring about.
CREATE TABLE IF NOT EXISTS feed_history (
  task_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  topics_json TEXT NOT NULL DEFAULT '[]',
  empty INTEGER NOT NULL DEFAULT 0
);

-- What the daily feed should keep in mind for the person: what they care about, what to stop
-- pushing, and what their reactions taught it. Written by the person's own tasks and by feed runs.
CREATE TABLE IF NOT EXISTS feed_memory (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('care','avoid','note')),
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('user','feed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feed_memory_owner ON feed_memory(owner_id, created_at);

-- Standing agreements the person asked the assistant to keep (rules, preferences,
-- facts, commitments): saved by executors through pa_task_kb, read back into
-- every execution thread once and searchable on demand.
CREATE TABLE IF NOT EXISTS agreements (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rule','preference','commitment','fact')),
  text TEXT NOT NULL,
  source_task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agreements_owner ON agreements(owner_id, updated_at);

-- Web Push subscriptions of each account's browsers (phones added to the home screen).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS task_revision AFTER UPDATE ON tasks
WHEN NEW.revision = OLD.revision
BEGIN UPDATE tasks SET revision=OLD.revision+1 WHERE id=NEW.id; END;

${KB_SCHEMA}
-- Shared knowledge bases (docs/SHARED-KB.md): who belongs to which. Only the owner runtime's
-- database holds them; each library's own contents live in its file under data/kbs/.
CREATE TABLE IF NOT EXISTS kb_libraries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  admin_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_library_members (
  library_id TEXT NOT NULL REFERENCES kb_libraries(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (library_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_kb_library_members_user ON kb_library_members(user_id);
CREATE TABLE IF NOT EXISTS kb_library_invites (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES kb_libraries(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  uses INTEGER NOT NULL DEFAULT 0
);

-- Dispatcher recall: past tasks indexed as CJK bigrams + latin words (BM25),
-- and what each dispatch saw and chose, for monitoring.
CREATE VIRTUAL TABLE IF NOT EXISTS task_search USING fts5(task_id UNINDEXED, owner_id UNINDEXED, title, body);
CREATE TABLE IF NOT EXISTS task_search_state (
  task_id TEXT PRIMARY KEY,
  hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recall_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  candidates_json TEXT NOT NULL,
  searches_json TEXT NOT NULL,
  rounds INTEGER NOT NULL,
  chosen_json TEXT NOT NULL,
  gold_task_id TEXT,
  gold_rank INTEGER,
  gold_in_window INTEGER,
  latency_ms INTEGER NOT NULL,
  prompt_chars INTEGER NOT NULL,
  failed INTEGER NOT NULL DEFAULT 0,
  fail_reason TEXT,
  repairs_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_recall_events_created ON recall_events(created_at);

-- Every Jev decision an executor asked for through the decision tool, per account.
CREATE TABLE IF NOT EXISTS decision_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  ok INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  question TEXT NOT NULL,
  options INTEGER NOT NULL,
  choice TEXT,
  confidence REAL,
  error TEXT,
  usage_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_decision_events_owner ON decision_events(owner_id, created_at);

-- Every job handed to the home printer, with the ink levels it started from.
CREATE TABLE IF NOT EXISTS print_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  file TEXT NOT NULL,
  pages INTEGER NOT NULL,
  copies INTEGER NOT NULL,
  settings TEXT NOT NULL,
  outcome TEXT NOT NULL,
  job_id INTEGER,
  ink TEXT NOT NULL
);

-- An account's standing request to be told when the printer's ink runs low; notified lists the colours already reported.
CREATE TABLE IF NOT EXISTS printer_ink_alerts (
  owner_id TEXT PRIMARY KEY,
  threshold INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  notified TEXT NOT NULL DEFAULT '[]',
  notified_at INTEGER
);

`;

export function openDb(dbPath: string): Db {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  migrate(db);
  const current = getMeta(db, "schema_version");
  if (current === null) {
    setMeta(db, "schema_version", String(SCHEMA_VERSION));
  } else if (Number(current) !== SCHEMA_VERSION) {
    throw new Error(`unsupported schema version ${current}, expected ${SCHEMA_VERSION}`);
  }
  return db;
}

/**
 * Idempotent, additive migrations for databases created before a column existed.
 * `CREATE TABLE IF NOT EXISTS` never alters an existing table, so each new column
 * is added here when the live schema is missing it. Safe to run on every open.
 */
function migrate(db: Db): void {
  const users = db.prepare("PRAGMA table_info(owners)").all() as Array<{ name: string }>;
  if (!users.some((c) => c.name === "role")) {
    db.exec("ALTER TABLE owners ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member'))");
    db.prepare("UPDATE owners SET role='owner' WHERE id=?").run(OWNER_USER_ID);
  }
  // Accounts are identified by email. Accounts from before email (and those an administrator
  // creates by name) get `<username>@personalagent.example`, flagged as a placeholder the person never sees;
  // the trigger fills it in for every insert that names no email, so no insert site can forget it.
  // The placeholder keeps the username's case: usernames are unique, so placeholders never collide.
  if (!users.some((c) => c.name === "email")) db.exec("ALTER TABLE owners ADD COLUMN email TEXT");
  if (!users.some((c) => c.name === "email_placeholder"))
    db.exec("ALTER TABLE owners ADD COLUMN email_placeholder INTEGER NOT NULL DEFAULT 0");
  db.exec(`UPDATE owners SET email=username||'@${PLACEHOLDER_EMAIL_DOMAIN}',email_placeholder=1 WHERE email IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_owners_email ON owners(email);
CREATE TRIGGER IF NOT EXISTS owners_placeholder_email AFTER INSERT ON owners WHEN NEW.email IS NULL BEGIN
  UPDATE owners SET email=NEW.username||'@${PLACEHOLDER_EMAIL_DOMAIN}',email_placeholder=1 WHERE id=NEW.id;
END;`);
  // Each account's public id (a UUID): the only thing besides its nickname that a sharepage it signs in to learns.
  // Filled for existing accounts here and by a trigger for every new one, as the placeholder email is.
  if (!users.some((c) => c.name === "public_id")) db.exec("ALTER TABLE owners ADD COLUMN public_id TEXT");
  db.exec(`UPDATE owners SET public_id=${UUID_SQL} WHERE public_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_owners_public_id ON owners(public_id);
CREATE TRIGGER IF NOT EXISTS owners_public_id AFTER INSERT ON owners WHEN NEW.public_id IS NULL BEGIN
  UPDATE owners SET public_id=${UUID_SQL} WHERE id=NEW.id;
END;`);
  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  if (!taskColumns.some((c) => c.name === "execution_conversation_id"))
    db.exec("ALTER TABLE tasks ADD COLUMN execution_conversation_id TEXT REFERENCES conversations(id)");
  if (!taskColumns.some((c) => c.name === "merged_into"))
    db.exec("ALTER TABLE tasks ADD COLUMN merged_into TEXT REFERENCES tasks(id)");
  if (!taskColumns.some((c) => c.name === "schedule_id")) db.exec("ALTER TABLE tasks ADD COLUMN schedule_id TEXT");
  // The console the message was typed in (x-client-platform: ios, android, mac, pwa, web), for the turn's environment brief (envs/policy.ts).
  if (!taskColumns.some((c) => c.name === "client_platform"))
    db.exec("ALTER TABLE tasks ADD COLUMN client_platform TEXT");
  const scheduleColumns = db.prepare("PRAGMA table_info(schedules)").all() as Array<{ name: string }>;
  if (!scheduleColumns.some((c) => c.name === "builtin")) db.exec("ALTER TABLE schedules ADD COLUMN builtin TEXT");
  // A schedule's condition (scheduleCondition.ts) and how its last check went.
  if (!scheduleColumns.some((c) => c.name === "condition_json"))
    db.exec("ALTER TABLE schedules ADD COLUMN condition_json TEXT");
  if (!scheduleColumns.some((c) => c.name === "last_check_json"))
    db.exec("ALTER TABLE schedules ADD COLUMN last_check_json TEXT");
  // Why a schedule paused itself ('failures': its runs kept ending unfinished), and since when its runs count towards that.
  if (!scheduleColumns.some((c) => c.name === "paused_for"))
    db.exec("ALTER TABLE schedules ADD COLUMN paused_for TEXT");
  if (!scheduleColumns.some((c) => c.name === "streak_from"))
    db.exec("ALTER TABLE schedules ADD COLUMN streak_from INTEGER NOT NULL DEFAULT 0");
  const vaultColumns = db.prepare("PRAGMA table_info(vault_entries)").all() as Array<{ name: string }>;
  if (!vaultColumns.some((c) => c.name === "method"))
    db.exec(
      "ALTER TABLE vault_entries ADD COLUMN method TEXT NOT NULL DEFAULT 'password' CHECK (method IN ('password','google'))",
    );
  // Where a claim's evidence came from: a task (the original), or in a shared library also a member's own words.
  // What a device link is: the Mac app (its phones, Chrome, terminal), the iPhone app (iosDevice.ts) or the Android app (docs/EXEC-ENVS.md).
  const linkColumns = db.prepare("PRAGMA table_info(device_links)").all() as Array<{ name: string }>;
  if (!linkColumns.some((c) => c.name === "kind"))
    db.exec(
      "ALTER TABLE device_links ADD COLUMN kind TEXT NOT NULL DEFAULT 'mac' CHECK (kind IN ('mac','ios','android'))",
    );
  // A table from before Android links: SQLite cannot change a CHECK, so the table is copied into one that allows it.
  const linkSql =
    (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='device_links'").get() as
        { sql: string } | undefined
    )?.sql ?? "";
  if (linkSql.includes("CHECK (kind IN ('mac','ios'))")) {
    db.exec(`BEGIN;
      CREATE TABLE device_links_android (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen_at INTEGER, kind TEXT NOT NULL DEFAULT 'mac' CHECK (kind IN ('mac','ios','android')));
      INSERT INTO device_links_android (id,owner_id,token_hash,name,created_at,last_seen_at,kind) SELECT id,owner_id,token_hash,name,created_at,last_seen_at,kind FROM device_links;
      DROP TABLE device_links;
      ALTER TABLE device_links_android RENAME TO device_links;
      CREATE INDEX IF NOT EXISTS idx_device_links_owner ON device_links(owner_id);
      COMMIT;`);
  }
  const kbSourceColumns = db.prepare("PRAGMA table_info(kb_sources)").all() as Array<{ name: string }>;
  if (!kbSourceColumns.some((c) => c.name === "kind"))
    db.exec("ALTER TABLE kb_sources ADD COLUMN kind TEXT NOT NULL DEFAULT 'task'");
  if (!kbSourceColumns.some((c) => c.name === "contributor"))
    db.exec("ALTER TABLE kb_sources ADD COLUMN contributor TEXT");
  const recallColumns = db.prepare("PRAGMA table_info(recall_events)").all() as Array<{ name: string }>;
  if (!recallColumns.some((c) => c.name === "fail_reason"))
    db.exec("ALTER TABLE recall_events ADD COLUMN fail_reason TEXT");
  if (!recallColumns.some((c) => c.name === "repairs_json"))
    db.exec("ALTER TABLE recall_events ADD COLUMN repairs_json TEXT NOT NULL DEFAULT '[]'");
  if (!recallColumns.some((c) => c.name === "jev_json")) db.exec("ALTER TABLE recall_events ADD COLUMN jev_json TEXT");
  if (!recallColumns.some((c) => c.name === "steps_json"))
    db.exec("ALTER TABLE recall_events ADD COLUMN steps_json TEXT");
  const columns = (db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!columns.includes("browser_required"))
    db.exec("ALTER TABLE turns ADD COLUMN browser_required INTEGER NOT NULL DEFAULT 1");
  if (!columns.includes("model")) {
    db.exec("ALTER TABLE turns ADD COLUMN model TEXT");
  }
  // Which Codex provider a conversation's thread currently runs on. NULL means
  // the ChatGPT provider, which is what every conversation predating the
  // optional bridge used.
  const conversationColumns = (db.prepare("PRAGMA table_info(conversations)").all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  if (!conversationColumns.includes("model_provider")) {
    db.exec("ALTER TABLE conversations ADD COLUMN model_provider TEXT");
  }
  // Accounts without a language once defaulted to Simplified Chinese, and now to English: those that already
  // have tasks keep the language they have been answered in. Checked once, so a later account is never assigned it.
  if (getMeta(db, "account.locale.legacy_checked") === null) {
    if (getMeta(db, "account.locale") === null && db.prepare("SELECT 1 FROM tasks LIMIT 1").get())
      setMeta(db, "account.locale", "zh-CN");
    setMeta(db, "account.locale.legacy_checked", "1");
  }
  // A single-slot mirror of the running turn that nothing read; `turns` is the record.
  db.exec("DROP TABLE IF EXISTS agent_state");
  // Lookups on every Codex notification and every task event; created here,
  // after the columns they cover are guaranteed to exist.
  db.exec(`
CREATE INDEX IF NOT EXISTS idx_conversations_thread ON conversations(codex_thread_id);
CREATE INDEX IF NOT EXISTS idx_turns_codex ON turns(codex_turn_id);
CREATE INDEX IF NOT EXISTS idx_events_turn ON events(turn_id);
CREATE INDEX IF NOT EXISTS idx_tasks_execution ON tasks(COALESCE(execution_conversation_id, conversation_id));
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_merged ON tasks(merged_into, created_at) WHERE merged_into IS NOT NULL;
`);
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

export function audit(db: Db, kind: string, detail?: string, ip?: string): void {
  db.prepare("INSERT INTO audit_log (ts, kind, detail, ip) VALUES (?, ?, ?, ?)").run(
    Date.now(),
    kind,
    detail ?? null,
    ip ?? null,
  );
}
