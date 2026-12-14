/** Constants, row shapes and helpers the task service layers share. */
import type { TurnAttachment } from "../../codex/manager.js";
import type { RecallSource } from "../recall.js";
import type { ScheduleSpec } from "../schedules.js";
import { t } from "../../i18n/index.js";

/** Bounded context keeps both live work and older matches in one Jev call. */
export const ACTIVE_CANDIDATES = 5;
export const RECENT_CANDIDATES = 5;
/** Scheduled runs (the daily feed, reminders) may take at most this many of the recent slots. */
export const RECENT_SCHEDULED_CANDIDATES = 1;
export const MAX_CANDIDATES = 14;
export const RECALLED = new Set<RecallSource>(["recall", "context"]);
export interface TaskRow {
  revision: number;
  id: string;
  client_message_id: string;
  conversation_id: string;
  execution_conversation_id: string | null;
  turn_id: string | null;
  title: string;
  input_text: string;
  attachments_json: string;
  related_task_id: string | null;
  merged_into: string | null;
  status: string;
  plan_json: string | null;
  model: string | null;
  effort: string | null;
  result: string | null;
  error: string | null;
  created_at: number;
  completed_at: number | null;
  schedule_id: string | null;
  client_platform?: string | null;
}
export interface ScheduleRow {
  id: string;
  owner_id: string;
  title: string;
  instruction: string;
  spec_json: string;
  timezone: string;
  resources_json: string;
  status: "active" | "paused" | "done";
  next_run_at: number | null;
  last_run_at: number | null;
  last_task_id: string | null;
  run_count: number;
  source_task_id: string | null;
  created_at: number;
  updated_at: number;
  builtin: string | null;
  /** A ScheduleCondition: each due run is checked in the sandbox first. */
  condition_json: string | null;
  /** The last ConditionCheck. */
  last_check_json: string | null;
  /** Set when the schedule paused itself: 'failures' after SCHEDULE_MAX_FAILURES unfinished runs in a row. */
  paused_for: string | null;
  /** Runs started before this (the last resume or change) no longer count as unfinished ones in a row. */
  streak_from: number;
}
/** The built-in daily feed: a schedule every account gets. */
export const DAILY_FEED = "daily_feed";
export const FEED_AT = "08:00";
/** Minutes between accounts' feeds: member n runs n of these after the owner's 08:00. */
export const FEED_STAGGER_MINUTES = 4;
/** The second feed of the day runs this long after the morning one, at the account's same minutes. */
export const FEED_SECOND_AFTER_MINUTES = 6 * 60;
export const clockText = (minutes: number) =>
  `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
/** The feed time of an account's slot (0 is the owner's 08:00). */
export function feedTimeFor(slot: number): string {
  return clockText(8 * 60 + slot * FEED_STAGGER_MINUTES);
}
export const clockMinutes = (at: string) => {
  const [h, m] = at.split(":").map(Number);
  return h! * 60 + m!;
};
/** The feed's two runs a day: in the morning at `at`, and six hours later. */
export const feedSpec = (at: string): ScheduleSpec => ({
  kind: "daily",
  at,
  times: [at, clockText(clockMinutes(at) + FEED_SECOND_AFTER_MINUTES)],
});
export const FEED_SPEC = feedSpec(FEED_AT);
/**
 * The feed's own instruction until the person words it themselves (the model reads it;
 * people see it in their language, `feedInstruction` in the catalog). Older feeds hold
 * the earlier Chinese one, which counts as the default too.
 */
export const FEED_INSTRUCTION =
  "From the user's past tasks, gather what they may find interesting today and the reminders they need";
export const LEGACY_FEED_INSTRUCTION = "根据你过往的任务，整理今天你可能感兴趣的内容和需要的提醒"; // i18n-exempt: the default instruction older feeds stored
export const isDefaultFeedInstruction = (instruction: string) =>
  [FEED_INSTRUCTION, LEGACY_FEED_INSTRUCTION].includes(instruction.trim());
/** The stored title of a new feed; people see the feed under `feedTitle` in their language, whatever its rows hold. */
export const FEED_TITLE = "Daily feed";
/** What the feed keeps in mind: what the person cares about, what to stop pushing, what their reactions taught it. */
export type FeedMemoryKind = "care" | "avoid" | "note";
export const FEED_MEMORY_KINDS: FeedMemoryKind[] = ["care", "avoid", "note"];
export const FEED_MEMORY_LABEL: Record<FeedMemoryKind, string> = { care: "care", avoid: "avoid", note: "note" };
/** Per kind; past it the oldest have to be removed first. */
export const FEED_MEMORY_MAX = 30;
export const FEED_INSTRUCTION_MAX = 1500;
/** The feed reads the person's tasks of this many days, at most this many, the newest in detail. */
export const FEED_TASK_DAYS = 7;
export const FEED_TASK_MAX = 800;
export const FEED_TASK_DETAILED = 60;
export const FEED_MEMORY_TEXT_MAX = 200;
export interface FeedMemoryRow {
  id: string;
  owner_id: string;
  kind: FeedMemoryKind;
  text: string;
  source: "user" | "feed";
  created_at: number;
}
/** The machine-readable lines a feed run ends with; never shown to the person. */
export const FEED_TOPICS = /<!--\s*feed-topics:\s*(\[[\s\S]*?\])\s*-->/;
export const FEED_EMPTY = /<!--\s*feed-empty\s*-->/;
/** A scheduled run that found nothing the person asked to be told ends its answer with this: no notification, no card in the feed. */
export const NOTHING_TO_REPORT = /\s*<!--\s*nothing-to-report\s*-->\s*/g;
/** A scheduled run that could not do its check at all (the site refused access, the page never loaded). */
export const COULD_NOT_CHECK = /\s*<!--\s*could-not-check\s*-->\s*/g;
/**
 * Which run of a blind streak tells the person: the first, the third (it is not a passing hiccup),
 * then once a week of daily runs. Silence on every one made a watch that never saw the site look like
 * one finding nothing (2026-11: a lululemon watch was refused for five weeks); telling on every one is
 * what the person had asked to stop.
 */
export const isBlind = (result: string | null) => {
  COULD_NOT_CHECK.lastIndex = 0;
  return COULD_NOT_CHECK.test(result ?? "");
};
export const tellsBlindRun = (streak: number) => streak === 1 || streak === 3 || (streak > 3 && (streak - 3) % 7 === 0);
export const FEED_MARKERS = /\s*<!--\s*feed-(?:topics:[\s\S]*?|empty\s*)-->\s*/g;
/** An account nobody opened for this long has all its schedules paused when the next one is due. */
export const SCHEDULES_IDLE_PAUSE_MS = 14 * 86_400_000;
/** A schedule whose runs end unfinished this many times in a row pauses itself, so it stops using tokens on work that cannot be done. */
export const SCHEDULE_MAX_FAILURES = 3;
/** A run that ended without doing its work: it failed, nobody knows how it ended, or it stopped to ask a person who is not there. */
export const RUN_UNFINISHED = new Set(["failed", "unknown", "needs_input"]);
/** How often due schedules are checked; a run starts at most this late. */
export const SCHEDULE_TICK_MS = 30_000;
/** A previous run in one of these states no longer holds the next one back. */
export const RUN_SETTLED = new Set([
  "completed",
  "failed",
  "interrupted",
  "unknown",
  "needs_input",
  "planning_failed",
  "blocked",
  "merge_failed",
  "merge_unknown",
  "merged",
]);
export interface TaskInput {
  userId?: string;
  text: string;
  clientMessageId: string;
  attachments?: TurnAttachment[];
  relatedTaskId?: string | null;
  /** The console language the message was sent from; it becomes the account's language. */
  locale?: string | null;
  /** The console it was typed in (x-client-platform): the device the user is on, for the environment brief. */
  platform?: string | null;
}
export const PLATFORMS = new Set(["ios", "android", "mac", "pwa", "web"]);
export const TERMINAL = new Set(["completed", "failed", "interrupted", "unknown"]);
/** How many widgets an execution prompt names. */
export const WIDGETS_SHOWN = 20;
/** How many sharepages an execution prompt names. */
export const SHAREPAGES_SHOWN = 12;
/** The task list's keyset cursor: [rank, time, id] of the last row a page held. */
export const encodeCursor = (key: [number, number, string]) => Buffer.from(JSON.stringify(key)).toString("base64url");
export class TaskCursorError extends Error {}
/** None of the account's schedules has this id. */
export class ScheduleNotFoundError extends Error {
  readonly code = "not_found";
  constructor() {
    super(t().tasks.schedules.notFound);
  }
}
export function decodeCursor(cursor: string): [number, number, string] {
  try {
    const key = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (
      Array.isArray(key) &&
      key.length === 3 &&
      Number.isInteger(key[0]) &&
      Number.isFinite(key[1]) &&
      typeof key[2] === "string"
    )
      return key as [number, number, string];
  } catch {
    /* falls through */
  }
  throw new TaskCursorError(t().tasks.errors.badCursor);
}
/** client_message_id prefix of messages from the voice gadget (submitGadget). */
export const GADGET_PREFIX = "gadget:";
/** client_message_id prefix of the continuation a hand-back of the browser sends (continueAfterHandBack); nobody typed it. */
export const HANDBACK_PREFIX = "handback:";
/** Related tasks an executor's turn gets as background, once sessions are expanded into their turns. */
export const MAX_RELATED_TURNS = 12;
export const DISPATCHED = new Set(["queued", "running", "stopping"]);
/** A session idle this long is picked up with a reminder that what it holds may be out of date. */
export const STALE_SESSION_HOURS = 6;
/** A task cut off by restarts carries on by itself this many times; after that its result waits to be checked. */
export const RESTART_RESUMES = 2;
