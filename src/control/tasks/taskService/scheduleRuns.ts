import { randomId } from "../../auth/passwords.js";
import type { TaskPlan, PlanningSchedule, ScheduleActionName } from "../planning.js";
import {
  describeNow,
  describeSchedule,
  formatWhen,
  MAX_ACTIVE_SCHEDULES,
  nextRun,
  validateSchedule,
  type ScheduleSpec,
} from "../schedules.js";
import {
  checkCondition,
  validateCondition,
  type ConditionCheck,
  type ScheduleCondition,
} from "../scheduleCondition.js";
import { runInLocaleOr, t } from "../../i18n/index.js";
import { DailyLimitError } from "../../quota.js";
import {
  TaskRow,
  ScheduleRow,
  DAILY_FEED,
  FEED_AT,
  clockMinutes,
  feedSpec,
  FEED_SPEC,
  FEED_INSTRUCTION,
  isDefaultFeedInstruction,
  FEED_TITLE,
  FeedMemoryKind,
  FEED_MEMORY_KINDS,
  FEED_MEMORY_LABEL,
  FEED_MEMORY_MAX,
  FEED_INSTRUCTION_MAX,
  FEED_TASK_DAYS,
  FEED_TASK_MAX,
  FEED_TASK_DETAILED,
  FEED_MEMORY_TEXT_MAX,
  FeedMemoryRow,
  FEED_TOPICS,
  FEED_EMPTY,
  SCHEDULES_IDLE_PAUSE_MS,
  RUN_SETTLED,
  ScheduleNotFoundError,
} from "./shared.js";
import { TaskServiceCore } from "./core.js";

/**
 * Schedules and the daily feed: creating and changing them, firing due runs, the
 * condition check before a run, and what a run's result tells the feed.
 */
export abstract class TaskScheduleRuns extends TaskServiceCore {
  protected planningSchedules(ownerId: string): PlanningSchedule[] {
    return (
      this.db
        .prepare("SELECT * FROM schedules WHERE owner_id=? AND status IN ('active','paused') ORDER BY created_at")
        .all(ownerId) as unknown as ScheduleRow[]
    ).map((s) => ({
      id: s.id,
      title: this.scheduleTitle(s),
      rule: describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec),
      status: s.status,
      instruction: s.instruction.slice(0, 400),
    }));
  }
  /** Every account gets the daily feed once; afterwards it is the person's to pause or resume. */
  protected ensureDailyFeed(): void {
    if (!this.cfg.agent.dailyFeed) return;
    const ownerId = this.cfg.runtimeUserId ?? "owner_1";
    if (!this.db.prepare("SELECT 1 FROM owners WHERE id=?").get(ownerId)) return;
    const at = this.cfg.agent.dailyFeedAt ?? FEED_AT;
    const existing = this.db
      .prepare("SELECT id,spec_json,timezone,status,next_run_at FROM schedules WHERE owner_id=? AND builtin=?")
      .get(ownerId, DAILY_FEED) as
      { id: string; spec_json: string; timezone: string; status: string; next_run_at: number | null } | undefined;
    if (existing) {
      // A feed still once a day at the shared 08:00 or the account's own minutes runs twice a day from those minutes;
      // a time the person chose stays. The next run is the first of the new times still ahead: a morning run made today is not repeated.
      const spec = JSON.parse(existing.spec_json) as ScheduleSpec;
      if (spec.kind !== "daily" || spec.times || (spec.at !== FEED_AT && spec.at !== at)) return;
      const next = feedSpec(at),
        now = Date.now();
      this.db
        .prepare("UPDATE schedules SET spec_json=?,next_run_at=?,updated_at=? WHERE id=?")
        .run(
          JSON.stringify(next),
          existing.status === "active" ? nextRun(next, now, existing.timezone) : existing.next_run_at,
          now,
          existing.id,
        );
      return;
    }
    const spec = feedSpec(at);
    const tz = this.cfg.browser.timezone;
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO schedules (id,owner_id,title,instruction,spec_json,timezone,resources_json,status,next_run_at,created_at,updated_at,builtin) VALUES (?,?,?,?,?,?,?,'active',?,?,?,?)",
      )
      .run(
        randomId("sched"),
        ownerId,
        FEED_TITLE,
        FEED_INSTRUCTION,
        JSON.stringify(spec),
        tz,
        JSON.stringify(["browser"]),
        nextRun(spec, now, tz),
        now,
        now,
        DAILY_FEED,
      );
  }
  /** Did the person send anything (not a scheduled run) since `since`? */
  protected spokeSince(ownerId: string, since: number): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM tasks WHERE schedule_id IS NULL AND created_at>=? AND conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) LIMIT 1",
      )
      .get(since, ownerId);
  }
  /** Remember what a finished feed run covered. */
  protected recordFeed(row: TaskRow): void {
    if (!row.schedule_id || this.scheduleRow(row.schedule_id)?.builtin !== DAILY_FEED) return;
    let topics: string[] = [];
    try {
      const match = FEED_TOPICS.exec(row.result ?? "");
      const parsed = match ? (JSON.parse(match[1]!) as unknown) : [];
      topics = Array.isArray(parsed)
        ? parsed
            .filter((t): t is string => typeof t === "string" && !!t.trim())
            .map((t) => t.trim().slice(0, 60))
            .slice(0, 10)
        : [];
    } catch {
      topics = [];
    }
    this.db
      .prepare(
        "INSERT INTO feed_history (task_id,owner_id,created_at,topics_json,empty) VALUES (?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET topics_json=excluded.topics_json,empty=excluded.empty",
      )
      .run(
        row.id,
        this.ownerId(row),
        row.created_at,
        JSON.stringify(topics),
        FEED_EMPTY.test(row.result ?? "") ? 1 : 0,
      );
  }
  /** What a feed run works from: every earlier task of the person, what recent feeds said and what followed, and what the feed was told to keep in mind. */
  protected feedBrief(row: TaskRow): string {
    const ownerId = this.ownerId(row);
    const s = row.schedule_id ? this.scheduleRow(row.schedule_id) : null;
    const tz = s?.timezone ?? this.cfg.browser.timezone;
    const date = (ts: number) => describeNow(ts, tz);
    const cut = (text: string | null, n: number) => {
      const c = [...(text ?? "").replace(/\s+/g, " ").trim()];
      return c.length > n ? c.slice(0, n - 1).join("") + "…" : c.join("");
    };
    // A window of days, not of tasks: on a busy account a fixed count covered barely one day.
    const mine = this.db
      .prepare(
        "SELECT * FROM tasks WHERE schedule_id IS NULL AND merged_into IS NULL AND created_at>=? AND created_at<? AND conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) ORDER BY created_at DESC LIMIT ?",
      )
      .all(
        row.created_at - FEED_TASK_DAYS * 86_400_000,
        row.created_at,
        ownerId,
        FEED_TASK_MAX,
      ) as unknown as TaskRow[];
    // The newest in detail; older ones by date and title, each title once.
    const titled = new Set<string>();
    const tasks = mine.flatMap((t, i) => {
      if (i < FEED_TASK_DETAILED)
        return [
          {
            date: date(t.created_at),
            title: t.title,
            request: cut(t.input_text, 160),
            status: t.status,
            result: cut(t.result, 200),
          },
        ];
      if (titled.has(t.title)) return [];
      titled.add(t.title);
      return [{ date: date(t.created_at), title: t.title }];
    });
    const feeds = this.db
      .prepare("SELECT * FROM feed_history WHERE owner_id=? AND created_at<? ORDER BY created_at DESC LIMIT 14")
      .all(ownerId, row.created_at) as Array<{
      task_id: string;
      created_at: number;
      topics_json: string;
      empty: number;
    }>;
    const feedHistory = feeds.map((f, i) => {
      const until = i === 0 ? row.created_at : feeds[i - 1]!.created_at;
      const after = mine
        .filter((t) => t.created_at > f.created_at && t.created_at < until)
        .map((t) => t.title)
        .slice(0, 8);
      // What the person said in reply to that very push (a task they started from it).
      const replies = (
        this.db
          .prepare(
            "SELECT title,input_text FROM tasks WHERE schedule_id IS NULL AND (related_task_id=? OR merged_into=?) AND created_at<? ORDER BY created_at LIMIT 5",
          )
          .all(f.task_id, f.task_id, row.created_at) as Array<{ title: string; input_text: string }>
      ).map((t) => ({ title: t.title, request: cut(t.input_text, 120) }));
      return {
        date: date(f.created_at),
        topics: JSON.parse(f.topics_json) as string[],
        nothingToday: !!f.empty,
        userTasksAfter: after,
        ...(replies.length ? { replies } : {}),
      };
    });
    const asked = s && !isDefaultFeedInstruction(s.instruction) ? s.instruction.trim() : null;
    // Which of the day's runs this is: the first is the morning feed, a later one the afternoon feed.
    const times = (() => {
      const spec = s ? (JSON.parse(s.spec_json) as ScheduleSpec) : FEED_SPEC;
      return spec.times ?? [spec.at ?? FEED_AT];
    })();
    const clock = clockMinutes(
      new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(
        row.created_at,
      ),
    );
    const afternoon = times.length > 1 && times.slice(1).some((at) => clock >= clockMinutes(at));
    // The last push in full, so this one repeats none of it (the morning one for the afternoon feed, yesterday's afternoon one for the morning).
    const last = s
      ? (this.db
          .prepare(
            "SELECT * FROM tasks WHERE schedule_id=? AND status='completed' AND created_at<? AND created_at>=? ORDER BY created_at DESC LIMIT 1",
          )
          .get(s.id, row.created_at, row.created_at - 86_400_000) as unknown as TaskRow | undefined)
      : undefined;
    const lastPush =
      last && !FEED_EMPTY.test(last.result ?? "")
        ? { date: date(last.created_at), text: cut(this.shownResult(last), 3000) }
        : null;
    const memory = this.feedMemory(ownerId);
    const kept = Object.fromEntries(
      FEED_MEMORY_KINDS.map((k) => [
        k,
        memory
          .filter((m) => m.kind === k)
          .map((m) => ({
            id: m.id,
            text: m.text,
            from: m.source === "user" ? "said by the user" : "learned by the feed",
            date: date(m.created_at),
          })),
      ]),
    );
    return [
      `This is the built-in daily feed (every day at ${times.join(" and ")}; this is the ${afternoon ? "afternoon" : "morning"} run), running automatically on ${date(row.created_at)}. The user is not in the conversation right now. Your job: from all of the user's past task records, the requests they made and the things they care about, pick the 3–8 things they are most likely to be interested in right now or need reminding of, and tell them briefly, like a thoughtful personal assistant. The feed is what brings people back every day, so it must be worth opening: each item is either news about something they follow (a price that moved, an order or a date coming up, someone waiting for a reply) or something new worth their time that grows out of what they have been asking about.`,
      afternoon
        ? "This is the afternoon feed; the user already had the morning one (lastPush below). Bring what is new since then: changes during the day to what they follow (prices, orders, deliveries, email that came in), news from the last few hours on their interests, things for this evening or tomorrow worth knowing now, and other new things from their interests that the morning did not cover, with something light and enjoyable for a short break. 2–5 items are enough here."
        : "This is the morning feed: start their day. First what today holds for them (dates, appointments, deadlines, deliveries, weather that matters for their plans), then what changed overnight in what they follow, then new things from their interests.",
      "Never repeat: no item, link or topic from lastPush (the previous push, shown in full) comes again, unless it materially changed since; then say only what changed. Two pushes on the same day must read as two different sets of news. If after checking there is truly nothing new since lastPush, give fewer items rather than repeat any.",
      "What makes an item worth opening: it is specific (a name, a number, a date, a place, a price), it is new (published or changed in the last day or two, or genuinely new to them), and it fits this person, not anyone. Leave out generic tips anyone could guess, encyclopedia facts and filler. Look widely before choosing: news sites, official announcements, deal and price-history sites, event listings, and what people are discussing now in forums, Reddit, Xiaohongshu or X on their topics; check several sources per interest and keep only the best find. Put the most compelling item first: the phone notification shows the start of your reply.",
      'This is proactive work and is not bound by the rules above to "match the effort to what the request actually needs" and "keep the commentary short": actually check things instead of writing from the records alone. Email, orders and prices are only one kind of lead and must not fill the whole feed. Many people mostly ask everyday questions (cooking, a baby, health, films, books, travel, culture) and track nothing; for them the new things below are the whole feed.',
      ...(asked
        ? [
            `The user's instruction for the daily feed (follow it first; it may change the default approach below, but never the read-only and safety rules): ${asked}`,
          ]
        : []),
      "Find leads in the task records: products and prices they watched (e.g. a computer, baby supplies), things they compared or hesitated to buy, upcoming dates and appointments (documents, vaccines, bills, trips), things half done or set aside for later, long-running interests, and the everyday questions themselves: what someone asks about shows what their days are about. The records are not limited to the last day; the older an interest, the more you must check that it still matters.",
      'When you need current information (prices, stock, weather, news), check it with the browser or the web, report only the facts you found with source links, and leave out what you could not find; never make anything up. For things they follow, report real changes, e.g. "The Mac Studio you follow dropped to $1,799 at Best Buy, $200 below last week"; when there is no earlier price to compare with, give today\'s price, whether it is on sale and how far it is from the usual price. A followed item with no change is left out, which is a reason to give more room to new things, never to send an empty feed.',
      'New things worth their time: for 2–4 interests in the recent records, find one concrete thing they have not seen yet and would likely enjoy or use today, checked on the web with a source link. For example: they looked for an old film, so another classic of that kind and where to watch it legally (free if possible); they asked how to cook or heat something, so a simple recipe with that ingredient for the season; they asked about a baby\'s food, so what comes next at that age from a pediatric source; they asked about a health complaint, so the care tip that matters most and when to see a doctor; a book or author, so a related work; a trip, so an event or the weather on those dates; a festival, solar term or date coming up that touches their interests. Each such item says which earlier question it grows from (e.g. "you asked about … yesterday") so it never feels random, and adds something new rather than repeating an answer they already got.',
      'Links in languages the user reads: first infer from the task records their main language (the one most requests are written in) and any other language they clearly read (they write some requests in it, paste or ask about material in it, read sites or documents in it, or say they study it); a language they only ask to have translated, or a few loanwords, does not count. Every link, card and button should lead to a page in their main language, or in another language they clearly read. Look for a reputable source written in their main language first (for Chinese readers e.g. 国家卫健委 / 中国疾控中心, 中国营养学会, 默沙东诊疗手册大众版, 丁香医生, WHO or UNICEF Chinese pages, a hospital\'s own Chinese articles; many official English sites also keep a translated page, so check for one). Only when the best source exists only in a language they do not read, still give it but say so next to the link (e.g. "英文网页") and put its key point in the item itself so they need not open it; never make a page they cannot read the main picture card or button. Items about local prices, shops or events may link to local sites in the local language.', // i18n-exempt: Chinese source names and the label asked of the model for Chinese feeds
      "Read-only look at the user's own pages: on sites where the user is already signed in in the sandbox browser, that appear in the task records, or that they asked you to check (e.g. Gmail or Outlook mail, X or Xiaohongshu feeds they follow, order pages on shopping sites, billing pages), you may open them to see whether anything needs a reminder today: email to act on or about to expire (bills, renewals, appointment confirmations, people waiting for a reply), order and delivery changes, important news from people or topics they follow. Strictly read-only: only open, scroll and read; never send, reply, comment, like, follow, buy, order, delete, archive or label anything, and change no settings. Do not open unread email or direct messages (that marks them read); judge by the titles and snippets in the list. Skip sites where the user is not signed in; do not sign in and do not ask the user for help. For private content such as email, write only the gist, never the full text. Close the tabs you opened when you are done.",
      "Avoid nagging: consult feedHistory (topics of the last few feeds; userTasksAfter are the user's new tasks afterwards; replies are what the user said in direct reply to that feed). A topic pushed on 3 days in a row recently with no related new task from the user since means they no longer care; stop pushing it unless something major has changed. New interests shown in the user's recent tasks come first; anything said yesterday with no change is not repeated (this drops repeated items, never the whole feed). In the remembered memory, care is what to watch more closely, avoid is what not to push again, and note is the user's habits and preferences about the feed; follow all of them.",
      "Keep improving: when feedHistory shows a clear reaction to the feed (e.g. a reply saying it helped, asking for more or to stop, a task started right after an item, or a topic pushed several times that nobody responded to), record it with pa_schedule's feed_update (source set to \"feed\"): add care for what to watch more closely, avoid for what not to push again, note for preferences about the feed's form and timing, and remove outdated or contradicting old entries. Change at most 3 entries each time, record only what has clear evidence, do not duplicate existing entries, and record nothing when unsure.",
      'Format: the first line is the heading "Picked for you today" (in Simplified Chinese write exactly 今日为你留意), followed by one item per thing, each one or two sentences, with links or map cards when needed; use picture cards (with images) for specific price drops, places worth visiting or articles worth reading. It should read quickly on a phone. Only when the records offer no lead at all (no interest, question or date to grow anything from; an unchanged price or no new email does not count), reply with a single sentence saying there is nothing in particular to flag today (in Simplified Chinese: 今天没有需要特别提醒的事), and write <!--feed-empty--> on a line of its own at the end.', // i18n-exempt: the exact Chinese wording asked of the model for Chinese feeds
      'On the last line by itself write <!--feed-topics: ["topic 1", "topic 2"]-->, listing the topics covered this time (short phrases, e.g. "Mac Studio price drop", "kid\'s vaccine appointment"); the system uses it to adjust later feeds and the user never sees this line. Do not ask a question and wait, and do not create schedules.',
      "Remembered memory:",
      JSON.stringify(kept),
      `The user's task records for the last ${FEED_TASK_DAYS} days (newest first; the newest ${FEED_TASK_DETAILED} carry request and result summaries, older ones only the date and title, with only the latest of identical titles):`,
      JSON.stringify(tasks),
      "Feed history feedHistory (newest first):",
      JSON.stringify(feedHistory),
      "The previous push lastPush (null if none in the last day):",
      JSON.stringify(lastPush),
    ].join("\n\n");
  }
  protected feedMemory(ownerId: string): FeedMemoryRow[] {
    return this.db
      .prepare("SELECT * FROM feed_memory WHERE owner_id=? ORDER BY created_at")
      .all(ownerId) as unknown as FeedMemoryRow[];
  }
  /**
   * The daily feed runs on the clock of the place the person last signed in from:
   * the same time of day, in that time zone. False when nothing changed.
   */
  followFeedTimezone(ownerId: string, tz: string): boolean {
    const s = this.db
      .prepare("SELECT * FROM schedules WHERE owner_id=? AND builtin=?")
      .get(ownerId, DAILY_FEED) as unknown as ScheduleRow | undefined;
    if (!s || s.timezone === tz) return false;
    const now = Date.now();
    // A paused or finished feed keeps no next run; resuming it counts in its new zone.
    const next = s.status === "active" ? nextRun(JSON.parse(s.spec_json) as ScheduleSpec, now, tz) : s.next_run_at;
    this.db.prepare("UPDATE schedules SET timezone=?,next_run_at=?,updated_at=? WHERE id=?").run(tz, next, now, s.id);
    return true;
  }
  protected feedSchedule(ownerId: string): ScheduleRow {
    const s = this.db
      .prepare("SELECT * FROM schedules WHERE owner_id=? AND builtin=?")
      .get(ownerId, DAILY_FEED) as unknown as ScheduleRow | undefined;
    if (!s) throw new Error("This account has no daily feed");
    return s;
  }
  /** The daily feed as the person's tasks see and change it. */
  feedSettings(userId: string) {
    const s = this.feedSchedule(userId);
    const tz = this.cfg.browser.timezone;
    return {
      title: this.scheduleTitle(s),
      rule: describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec),
      status: s.status,
      nextRun: s.next_run_at && s.status === "active" ? formatWhen(s.next_run_at, s.timezone) : null,
      instruction: this.scheduleInstruction(s),
      customized: !isDefaultFeedInstruction(s.instruction),
      memory: this.feedMemory(userId).map((m) => ({
        id: m.id,
        kind: m.kind,
        text: m.text,
        source: m.source,
        date: describeNow(m.created_at, tz),
      })),
    };
  }
  /**
   * Change what the daily feed does: the person's own instruction (empty puts the
   * default back), its time, and what it keeps in mind. All or nothing.
   */
  updateFeed(userId: string, args: Record<string, unknown>): string {
    const s = this.feedSchedule(userId);
    const source = args.source === "feed" ? "feed" : "user";
    const now = Date.now();
    const said: string[] = [];
    let instruction: string | null = null;
    if (args.instruction !== undefined && args.instruction !== null) {
      if (typeof args.instruction !== "string") throw new Error("instruction must be text");
      const text = args.instruction.trim();
      if ([...text].length > FEED_INSTRUCTION_MAX)
        throw new Error(`instruction is too long (at most ${FEED_INSTRUCTION_MAX} characters)`);
      instruction = text || FEED_INSTRUCTION;
      said.push(text ? "Updated the daily feed's instruction" : "Restored the daily feed's default instruction");
    }
    let timing: { spec: ScheduleSpec; next: number } | null = null;
    if (args.times !== undefined && args.times !== null) {
      if (!Array.isArray(args.times) || !args.times.length || args.times.length > 3)
        throw new Error("times must list 1–3 push times");
      const checked = validateSchedule({ kind: "daily", times: args.times }, now, s.timezone);
      if ("error" in checked) throw new Error(checked.error);
      timing = checked;
      said.push(`Feed time changed to ${describeSchedule(checked.spec)}`);
    } else if (args.at !== undefined && args.at !== null) {
      // A new morning time moves the afternoon run with it; a feed the person made once a day stays once a day.
      const twice = ((JSON.parse(s.spec_json) as ScheduleSpec).times?.length ?? 1) > 1;
      const checked = validateSchedule(
        twice && typeof args.at === "string" && /^\d{2}:\d{2}$/.test(args.at)
          ? feedSpec(args.at)
          : { kind: "daily", at: args.at },
        now,
        s.timezone,
      );
      if ("error" in checked) throw new Error(checked.error);
      timing = checked;
      said.push(`Feed time changed to ${describeSchedule(checked.spec)}`);
    }
    const existing = this.feedMemory(userId);
    const removeIds = new Set(Array.isArray(args.remove) ? args.remove.map(String) : []);
    for (const id of removeIds) if (!existing.some((m) => m.id === id)) throw new Error(`No memory with id ${id}`);
    const adds: Array<{ kind: FeedMemoryKind; text: string }> = [];
    let kept = 0;
    for (const item of Array.isArray(args.add) ? args.add : []) {
      const { kind, text } = (item ?? {}) as { kind?: unknown; text?: unknown };
      if (!FEED_MEMORY_KINDS.includes(kind as FeedMemoryKind))
        throw new Error("kind in add must be care, avoid or note");
      const t = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
      if (!t || [...t].length > FEED_MEMORY_TEXT_MAX)
        throw new Error(`text in add must not be empty and is at most ${FEED_MEMORY_TEXT_MAX} characters`);
      if (existing.some((m) => m.kind === kind && m.text === t && !removeIds.has(m.id))) kept += 1;
      else if (!adds.some((a) => a.kind === kind && a.text === t)) adds.push({ kind: kind as FeedMemoryKind, text: t });
    }
    // Caring about something again takes it off the do-not-push list, and the other way round.
    for (const a of adds) {
      const opposite = a.kind === "care" ? "avoid" : a.kind === "avoid" ? "care" : null;
      for (const m of existing) if (m.kind === opposite && m.text === a.text) removeIds.add(m.id);
    }
    for (const kind of FEED_MEMORY_KINDS) {
      const count =
        existing.filter((m) => m.kind === kind && !removeIds.has(m.id)).length +
        adds.filter((a) => a.kind === kind).length;
      if (count > FEED_MEMORY_MAX)
        throw new Error(
          `"${FEED_MEMORY_LABEL[kind]}" holds at most ${FEED_MEMORY_MAX} entries; remove outdated ones first`,
        );
    }
    if (!instruction && !timing && !adds.length && !removeIds.size) {
      if (kept) return "These are already remembered; nothing changed.";
      throw new Error("Nothing to change: give instruction, at, times, add or remove");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (instruction)
        this.db.prepare("UPDATE schedules SET instruction=?,updated_at=? WHERE id=?").run(instruction, now, s.id);
      if (timing)
        this.db
          .prepare(
            "UPDATE schedules SET spec_json=?,next_run_at=CASE WHEN status='active' THEN ? ELSE next_run_at END,updated_at=? WHERE id=?",
          )
          .run(JSON.stringify(timing.spec), timing.next, now, s.id);
      for (const id of removeIds) this.db.prepare("DELETE FROM feed_memory WHERE id=? AND owner_id=?").run(id, userId);
      adds.forEach((a, i) =>
        this.db
          .prepare("INSERT INTO feed_memory (id,owner_id,kind,text,source,created_at) VALUES (?,?,?,?,?,?)")
          .run(randomId("feedmem"), userId, a.kind, a.text, source, now + i),
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    if (adds.length)
      said.push(`Remembered ${adds.length} (${adds.map((a) => `${FEED_MEMORY_LABEL[a.kind]}: ${a.text}`).join("; ")})`);
    if (removeIds.size) said.push(`Removed ${removeIds.size} old`);
    if (kept) said.push(`${kept} already remembered`);
    if (timing) this.schedule();
    return said.join("; ") + ".";
  }
  /** Store one schedule for the account (the cap applies however it was asked for); its id, or why not. */
  protected insertSchedule(
    ownerId: string,
    s: {
      title: string;
      instruction: string;
      spec: ScheduleSpec;
      nextRunAt: number;
      resources: string[];
      sourceTaskId: string | null;
      condition?: ScheduleCondition | null;
    },
  ): { id: string } | { refused: string } {
    const active = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM schedules WHERE owner_id=? AND status='active' AND builtin IS NULL")
        .get(ownerId) as { n: number }
    ).n;
    if (active >= MAX_ACTIVE_SCHEDULES)
      return { refused: t().tasks.schedules.limitReached(active, MAX_ACTIVE_SCHEDULES) };
    const id = randomId("sched");
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO schedules (id,owner_id,title,instruction,spec_json,timezone,resources_json,status,next_run_at,source_task_id,created_at,updated_at,condition_json) VALUES (?,?,?,?,?,?,?,'active',?,?,?,?,?)",
      )
      .run(
        id,
        ownerId,
        s.title,
        s.instruction,
        JSON.stringify(s.spec),
        this.cfg.browser.timezone,
        JSON.stringify(s.resources),
        s.nextRunAt,
        s.sourceTaskId,
        now,
        now,
        s.condition ? JSON.stringify(s.condition) : null,
      );
    return { id };
  }
  /** What was set up, for the person. */
  protected scheduleCreated(
    title: string,
    instruction: string,
    spec: ScheduleSpec,
    nextRunAt: number,
    conditional = false,
  ): string {
    const tz = this.cfg.browser.timezone;
    const words = t().tasks.schedules;
    return [
      words.created(title, describeSchedule(spec), tz, formatWhen(nextRunAt, tz)),
      words.eachRun(instruction),
      ...(conditional ? [words.conditional] : []),
      words.manageHint,
    ].join("\n\n");
  }
  /** Store the schedule a plan asked for; the sentence that tells the person what was set up. */
  protected createSchedule(row: TaskRow, plan: TaskPlan, runningNow = false): string {
    const planned = plan.schedule!;
    const stored = this.insertSchedule(this.ownerId(row), {
      title: plan.title,
      instruction: planned.instruction,
      spec: planned.spec,
      nextRunAt: planned.nextRunAt,
      resources: plan.resources,
      sourceTaskId: row.id,
    });
    if ("refused" in stored) return stored.refused;
    if (runningNow)
      return t().tasks.schedules.createdRunningNow(
        describeSchedule(planned.spec),
        formatWhen(planned.nextRunAt, this.cfg.browser.timezone),
      );
    return this.scheduleCreated(plan.title, planned.instruction, planned.spec, planned.nextRunAt);
  }
  /**
   * An executor's schedule tool (scheduleTool.ts): set up a schedule for the account,
   * kept here and run as new tasks whatever conversation asked for it.
   */
  createScheduleFor(
    userId: string,
    input: { title?: unknown; instruction?: unknown; schedule?: unknown; needsBrowser?: unknown; condition?: unknown },
  ):
    | { ok: true; message: string; schedule: ReturnType<TaskScheduleRuns["viewSchedule"]> }
    | { ok: false; error: string } {
    const words = t().tasks.schedules;
    const title = typeof input.title === "string" ? [...input.title.trim()].slice(0, 40).join("") : "";
    const instruction = typeof input.instruction === "string" ? input.instruction.trim().slice(0, 2000) : "";
    if (!title) return { ok: false, error: words.emptyTitle };
    if (!instruction) return { ok: false, error: words.emptyInstruction };
    const checked = validateSchedule(input.schedule, Date.now(), this.cfg.browser.timezone);
    if ("error" in checked) return { ok: false, error: checked.error };
    const condition = input.condition === undefined ? { condition: null } : validateCondition(input.condition);
    if ("error" in condition) return { ok: false, error: condition.error };
    const stored = this.insertSchedule(userId, {
      title,
      instruction,
      spec: checked.spec,
      nextRunAt: checked.next,
      resources: input.needsBrowser === false ? [] : ["browser"],
      sourceTaskId: null,
      condition: condition.condition,
    });
    if ("refused" in stored) return { ok: false, error: stored.refused };
    return {
      ok: true,
      message: this.scheduleCreated(title, instruction, checked.spec, checked.next, !!condition.condition),
      schedule: this.viewSchedule(this.scheduleRow(stored.id)!),
    };
  }
  /**
   * Change one of the account's schedules: its name, what each run does, its rule, whether
   * runs use the browser. A new rule counts its runs (maxRuns) afresh from now, and an ended
   * schedule with runs ahead starts again within the active cap. The built-in feed is
   * changed through its own settings instead.
   */
  updateScheduleFor(
    userId: string,
    input: {
      id?: unknown;
      title?: unknown;
      instruction?: unknown;
      schedule?: unknown;
      needsBrowser?: unknown;
      condition?: unknown;
    },
  ):
    | { ok: true; message: string; schedule: ReturnType<TaskScheduleRuns["viewSchedule"]> }
    | { ok: false; error: string; code?: "not_found" } {
    const words = t().tasks.schedules;
    const s = this.scheduleRow(String(input.id ?? ""));
    if (!s || s.owner_id !== userId) return { ok: false, error: words.notFound, code: "not_found" };
    if (s.builtin) return { ok: false, error: words.builtinFeed(this.scheduleTitle(s)) };
    let title = s.title,
      instruction = s.instruction,
      resources = s.resources_json;
    if (input.title !== undefined) {
      title = typeof input.title === "string" ? [...input.title.trim()].slice(0, 40).join("") : "";
      if (!title) return { ok: false, error: words.emptyTitle };
    }
    if (input.instruction !== undefined) {
      instruction = typeof input.instruction === "string" ? input.instruction.trim().slice(0, 2000) : "";
      if (!instruction) return { ok: false, error: words.emptyInstruction };
    }
    if (typeof input.needsBrowser === "boolean") resources = JSON.stringify(input.needsBrowser ? ["browser"] : []);
    // A new or removed condition starts without the old one's last check.
    let condition = s.condition_json,
      lastCheck = s.last_check_json;
    if (input.condition !== undefined) {
      const checked = validateCondition(input.condition);
      if ("error" in checked) return { ok: false, error: checked.error };
      const next = checked.condition ? JSON.stringify(checked.condition) : null;
      if (next !== condition) {
        condition = next;
        lastCheck = null;
      }
    }
    const now = Date.now();
    let spec = JSON.parse(s.spec_json) as ScheduleSpec,
      next = s.next_run_at,
      status = s.status,
      runCount = s.run_count;
    if (input.schedule !== undefined) {
      const checked = validateSchedule(input.schedule, now, s.timezone);
      if ("error" in checked) return { ok: false, error: checked.error };
      ({ spec, next } = checked);
      runCount = 0;
      if (status === "done") {
        const active = (
          this.db
            .prepare("SELECT COUNT(*) AS n FROM schedules WHERE owner_id=? AND status='active' AND builtin IS NULL")
            .get(userId) as { n: number }
        ).n;
        if (active >= MAX_ACTIVE_SCHEDULES)
          return { ok: false, error: words.limitRestart(active, MAX_ACTIVE_SCHEDULES) };
        status = "active";
      }
    }
    // A changed schedule starts over: earlier unfinished runs no longer count against it.
    this.db
      .prepare(
        "UPDATE schedules SET title=?,instruction=?,spec_json=?,resources_json=?,status=?,next_run_at=?,run_count=?,condition_json=?,last_check_json=?,paused_for=?,streak_from=?,updated_at=? WHERE id=?",
      )
      .run(
        title,
        instruction,
        JSON.stringify(spec),
        resources,
        status,
        status === "done" ? null : next,
        runCount,
        condition,
        lastCheck,
        status === "paused" ? s.paused_for : null,
        now,
        now,
        s.id,
      );
    const tz = s.timezone;
    const when =
      status === "paused"
        ? words.updatedPaused
        : status === "done"
          ? words.updatedDone
          : words.updatedNext(formatWhen(next!, tz));
    return {
      ok: true,
      message: [
        words.updated(title, describeSchedule(spec), tz, when),
        words.eachRun(instruction),
        ...(condition ? [words.conditional] : []),
      ].join("\n\n"),
      schedule: this.viewSchedule(this.scheduleRow(s.id)!),
    };
  }
  /** Pause, resume or cancel one of the owner's schedules; the sentence that says what happened. */
  protected applyScheduleAction(ownerId: string, id: string, action: ScheduleActionName): string {
    const words = t().tasks.schedules;
    const s = this.scheduleRow(id);
    if (!s || s.owner_id !== ownerId) return words.missing;
    const now = Date.now();
    const title = this.scheduleTitle(s);
    if (action === "cancel" && s.builtin) {
      this.db.prepare("UPDATE schedules SET status='paused',paused_for=NULL,updated_at=? WHERE id=?").run(now, id);
      return words.builtinClosed(title);
    }
    if (action === "cancel") {
      this.db.prepare("DELETE FROM schedules WHERE id=?").run(id);
      return words.cancelled(title);
    }
    if (action === "pause") {
      this.db.prepare("UPDATE schedules SET status='paused',paused_for=NULL,updated_at=? WHERE id=?").run(now, id);
      return words.paused(title);
    }
    const next = nextRun(JSON.parse(s.spec_json) as ScheduleSpec, now, s.timezone);
    if (next === null) {
      this.db
        .prepare("UPDATE schedules SET status='done',next_run_at=NULL,paused_for=NULL,updated_at=? WHERE id=?")
        .run(now, id);
      return words.noNextRun(title);
    }
    // Resumed by the person: the unfinished runs before this no longer count.
    this.db
      .prepare(
        "UPDATE schedules SET status='active',next_run_at=?,paused_for=NULL,streak_from=?,updated_at=? WHERE id=?",
      )
      .run(next, now, now, id);
    return words.resumed(title, formatWhen(next, s.timezone));
  }
  /** Start every run that is due; a run missed while the service was down is made up once. */
  protected runDueSchedules(): void {
    if (this.closed) return;
    const now = Date.now();
    const ownerId = this.cfg.runtimeUserId ?? "owner_1";
    const due = this.db
      .prepare(
        "SELECT * FROM schedules WHERE owner_id=? AND status='active' AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at",
      )
      .all(ownerId, now) as unknown as ScheduleRow[];
    if (due.length && this.lastOpened) {
      // Nobody opened the console (or sent a message, say from a gadget) for 14 days: every schedule is paused, not run.
      const opened = this.lastOpened();
      const spoke = (
        this.db
          .prepare(
            "SELECT MAX(created_at) AS at FROM tasks WHERE schedule_id IS NULL AND conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)",
          )
          .get(ownerId) as { at: number | null }
      ).at;
      const last = Math.max(opened ?? 0, spoke ?? 0);
      if (last && now - last > SCHEDULES_IDLE_PAUSE_MS) {
        this.db
          .prepare("UPDATE schedules SET status='paused',updated_at=? WHERE owner_id=? AND status='active'")
          .run(now, ownerId);
        return;
      }
    }
    for (const s of due) {
      if (this.checking.has(s.id)) continue;
      // Runs that settled out of sight (a restart, say) count as well: it pauses now instead of running again.
      if (this.pauseIfFailing(s.id)) continue;
      try {
        if (s.condition_json && !s.builtin) this.checkThenFire(s, now);
        else this.fireSchedule(s, now);
      } catch {
        // A run that cannot start (the model is unavailable, say) waits for the next beat.
        const next = nextRun(JSON.parse(s.spec_json) as ScheduleSpec, now, s.timezone);
        this.db
          .prepare("UPDATE schedules SET next_run_at=?,status=?,updated_at=? WHERE id=?")
          .run(next, next === null ? "done" : s.status, now, s.id);
      }
    }
    if (due.length) this.schedule();
  }
  /** Start one run of a schedule (unless the previous one is still going) and move it on. */
  protected fireSchedule(s: ScheduleRow, now: number, manual = false): string | null {
    const spec = JSON.parse(s.spec_json) as ScheduleSpec;
    const previous = s.last_task_id ? this.get(s.last_task_id) : null;
    // The daily feed stays quiet unless the person sent something in the past day.
    const quiet = s.builtin === DAILY_FEED && !manual && !this.spokeSince(s.owner_id, now - 24 * 3600_000);
    const busy = quiet || (!!previous && !RUN_SETTLED.has(previous.status));
    const taskId = busy ? null : this.startScheduledRun(s, previous, manual ? `manual:${now}` : String(s.next_run_at));
    const runs = s.run_count + (taskId ? 1 : 0);
    const next = manual ? s.next_run_at : nextRun(spec, now, s.timezone);
    const done = next === null || (spec.maxRuns != null && runs >= spec.maxRuns);
    this.db
      .prepare(
        "UPDATE schedules SET run_count=?,last_run_at=?,last_task_id=?,next_run_at=?,status=?,updated_at=? WHERE id=?",
      )
      .run(
        runs,
        taskId ? now : s.last_run_at,
        taskId ?? s.last_task_id,
        done ? null : next,
        done ? "done" : s.status,
        now,
        s.id,
      );
    return taskId;
  }
  /**
   * A due run of a schedule with a condition: the schedule moves on to its next time at
   * once, then the condition runs in the sandbox (woken if it was stopped for idleness).
   * Only when it is met does the run start, as any other scheduled run; not met or an
   * error is recorded and nothing reaches a model. A previous run still going skips the
   * check itself. Manual runs ("run now") do not check.
   */
  protected checkThenFire(s: ScheduleRow, now: number): void {
    const spec = JSON.parse(s.spec_json) as ScheduleSpec;
    const previous = s.last_task_id ? this.get(s.last_task_id) : null;
    const next = nextRun(spec, now, s.timezone);
    const key = String(s.next_run_at);
    this.db
      .prepare("UPDATE schedules SET next_run_at=?,status=?,updated_at=? WHERE id=?")
      .run(next, next === null ? "done" : s.status, now, s.id);
    if (previous && !RUN_SETTLED.has(previous.status)) return;
    const condition = JSON.parse(s.condition_json!) as ScheduleCondition;
    const unavailable = (): ConditionCheck & { fullOutput: string } => ({
      at: Date.now(),
      result: "error",
      error: "unavailable",
      fullOutput: "",
    });
    this.checking.add(s.id);
    void (async () => {
      const sandbox = this.resourceSandbox;
      const awake = sandbox
        ? await (this.sandboxWake?.() ?? Promise.resolve()).then(
            () => true,
            () => false,
          )
        : false;
      const check =
        sandbox && awake
          ? await checkCondition(sandbox, condition, this.cfg.sandbox.containerWorkspaceDir)
          : unavailable();
      if (this.closed) return;
      const { fullOutput, ...shown } = check;
      runInLocaleOr(
        () => this.locale(),
        () => {
          // Deleted, paused or given another condition while it ran: this check no longer counts.
          const current = this.scheduleRow(s.id);
          if (!current || current.status === "paused" || current.condition_json !== s.condition_json) return;
          const taskId = check.result === "fired" ? this.startScheduledRun(current, previous, key, fullOutput) : null;
          const runs = current.run_count + (taskId ? 1 : 0);
          const done = current.status === "done" || (spec.maxRuns != null && runs >= spec.maxRuns);
          this.db
            .prepare(
              "UPDATE schedules SET last_check_json=?,run_count=?,last_run_at=?,last_task_id=?,next_run_at=?,status=?,updated_at=? WHERE id=?",
            )
            .run(
              JSON.stringify(shown),
              runs,
              taskId ? check.at : current.last_run_at,
              taskId ?? current.last_task_id,
              done ? null : current.next_run_at,
              done ? "done" : current.status,
              Date.now(),
              s.id,
            );
          if (taskId) this.schedule();
        },
      );
    })()
      .catch(() => undefined)
      .finally(() => this.checking.delete(s.id));
  }
  /** A scheduled run is already planned: the schedule's instruction, resources and the previous run as background. */
  protected startScheduledRun(
    s: ScheduleRow,
    previous: TaskRow | null,
    key: string,
    conditionOutput?: string,
  ): string | null {
    const clientMessageId = `schedule:${s.id}:${key}`;
    if (this.db.prepare("SELECT 1 FROM tasks WHERE client_message_id=?").get(clientMessageId)) return null;
    // With the day's tokens used up a run is skipped, as a run whose condition is not met is: no task, no notification.
    if (this.overQuota() !== null) return null;
    // Scheduled runs are on Terra at Auto: Jev picks the effort from the instruction before the run starts.
    const frozen = this.agent.scheduleSettings(s.owner_id, {
      conversationId: "main",
      text: s.instruction,
      clientMessageId,
    });
    const auto = this.jev?.enabled ? frozen.auto : null;
    const id = randomId("task");
    const plan: TaskPlan = {
      title: s.title,
      description: t().tasks.schedules.runDescription(describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec)),
      related: previous && s.builtin !== DAILY_FEED ? [previous.id] : [],
      dependencies: [],
      resources: JSON.parse(s.resources_json) as string[],
      appendTo: null,
      resume: null,
      clarification: null,
      ...(conditionOutput !== undefined ? { conditionOutput } : {}),
      ...(auto ? { awaitingEffort: true } : {}),
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const conv = this.agent.createConversation({
        ownerId: s.owner_id,
        title: t().tasks.conversations.scheduled(this.scheduleTitle(s)),
        model: frozen.model,
      });
      const last = this.db.prepare("SELECT MAX(created_at) AS n FROM tasks").get() as { n: number | null };
      const now = Math.max(Date.now(), (last.n ?? 0) + 1);
      this.db
        .prepare(
          "INSERT INTO tasks (id,client_message_id,conversation_id,title,input_text,attachments_json,model,effort,created_at,status,plan_json,schedule_id) VALUES (?,?,?,?,?,'[]',?,?,?,'waiting',?,?)",
        )
        .run(
          id,
          clientMessageId,
          conv.id,
          s.title,
          s.instruction,
          frozen.model,
          frozen.effort,
          now,
          JSON.stringify(plan),
          s.id,
        );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    if (auto)
      void this.askEffort(auto, s.instruction, [], Date.now()).then((effort) => {
        const row = this.get(id);
        if (this.closed || row?.status !== "waiting") return;
        const { awaitingEffort: _, ...rest } = JSON.parse(row.plan_json!) as TaskPlan;
        this.db
          .prepare("UPDATE tasks SET effort=?,plan_json=? WHERE id=?")
          .run(effort.source === "jev" ? effort.effort : row.effort, JSON.stringify({ ...rest, effort }), id);
        this.schedule();
      });
    return id;
  }
  protected scheduledRunNote(row: TaskRow): string {
    const blind = row.schedule_id ? this.blindStreak(row.schedule_id, row.created_at - 1) : 0;
    const s = row.schedule_id ? this.scheduleRow(row.schedule_id) : null;
    if (s?.builtin === DAILY_FEED) return this.feedBrief(row);
    const n = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE schedule_id=? AND created_at<=?")
        .get(row.schedule_id, row.created_at) as { n: number }
    ).n;
    const rule = s ? ` (${describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec)})` : "";
    const plan = JSON.parse(row.plan_json!) as TaskPlan;
    const condition =
      plan.conditionOutput === undefined
        ? ""
        : ` It started because its condition check (a script run in the sandbox before each due time) was met${plan.conditionOutput ? `; the check printed:\n\`\`\`\n${plan.conditionOutput}\n\`\`\`\nUse this as the reason it fired.` : " (the check printed nothing)."}`;
    return `This is run ${n} of the scheduled task "${row.title}"${rule}, started automatically at ${formatWhen(row.created_at, s?.timezone ?? this.cfg.browser.timezone)}. The user is not in the conversation right now: finish the work and report the result directly, write anything that needs the user's decision or confirmation into the result, do not ask a question and wait, and do not create another schedule. When the task or the user's standing agreements say to stay quiet unless something is found (a threshold not reached, nothing new), and this run found nothing to tell: do the whole check all the same, then make the final answer one or two lines on what you checked and found, ending with a line that is exactly <!--nothing-to-report-->. The user is then not notified and the run is kept in the schedule's history only. A check you could not do is not nothing found: when the site refused access, the page would not load or the figure could not be read even after the other sources the task allows, say in one or two lines what could not be checked and what the user could do about it (another store or link, opening the site once themselves), and end with a line that is exactly <!--could-not-check--> instead; the system decides whether this run notifies the user.${blind ? ` The previous ${blind === 1 ? "run" : `${blind} runs in a row`} could not do the check either.` : ""} Never end with an empty final answer.${plan.related.length ? " The background includes the previous run's result, so you can say what changed since then." : ""}${condition}`;
  }
  protected viewSchedule(s: ScheduleRow) {
    const last = s.last_task_id ? this.get(s.last_task_id) : null;
    return {
      id: s.id,
      title: this.scheduleTitle(s),
      instruction: this.scheduleInstruction(s),
      rule: describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec),
      spec: JSON.parse(s.spec_json) as ScheduleSpec,
      needsBrowser: (JSON.parse(s.resources_json) as string[]).includes("browser"),
      status: s.status,
      timezone: s.timezone,
      nextRunAt: s.next_run_at,
      nextRunText: s.next_run_at ? formatWhen(s.next_run_at, s.timezone) : null,
      lastRunAt: s.last_run_at,
      lastTask: last ? { id: last.id, status: last.status } : null,
      runCount: s.run_count,
      createdAt: s.created_at,
      builtin: s.builtin,
      condition: s.condition_json ? (JSON.parse(s.condition_json) as ScheduleCondition) : null,
      lastCheck: s.last_check_json ? (JSON.parse(s.last_check_json) as ConditionCheck) : null,
      // Its own mark: how many latest runs in a row ended unfinished, and whether it paused itself over that.
      failures: this.scheduleFailures(s),
      pausedFor: s.status === "paused" ? s.paused_for : null,
      ...(s.builtin === DAILY_FEED
        ? {
            feed: {
              customized: !isDefaultFeedInstruction(s.instruction),
              memory: this.feedMemory(s.owner_id).map((m) => ({
                id: m.id,
                kind: m.kind,
                text: m.text,
                source: m.source,
              })),
            },
          }
        : {}),
    };
  }
  listSchedules(userId: string) {
    return (
      this.db
        .prepare(
          "SELECT * FROM schedules WHERE owner_id=? ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, next_run_at, created_at DESC",
        )
        .all(userId) as unknown as ScheduleRow[]
    ).map((s) => this.viewSchedule(s));
  }
  /** Pause, resume or cancel from the schedules page. */
  changeSchedule(id: string, userId: string, action: ScheduleActionName) {
    const s = this.scheduleRow(id);
    if (!s || s.owner_id !== userId) throw new ScheduleNotFoundError();
    const message = this.applyScheduleAction(userId, id, action);
    const after = this.scheduleRow(id);
    return { message, schedule: after ? this.viewSchedule(after) : null };
  }
  /** One extra run right now; the regular rhythm is unchanged. */
  runScheduleNow(id: string, userId: string) {
    const s = this.scheduleRow(id);
    if (!s || s.owner_id !== userId) throw new ScheduleNotFoundError();
    if (s.status === "done") throw new Error(t().tasks.schedules.ended);
    const resetsAt = this.overQuota();
    if (resetsAt !== null) throw new DailyLimitError(resetsAt, this.accountZone());
    const taskId = this.fireSchedule(s, Date.now(), true);
    if (!taskId) throw new Error(t().tasks.schedules.stillRunning);
    this.schedule();
    return { task: this.view(this.get(taskId)!), schedule: this.viewSchedule(this.scheduleRow(id)!) };
  }
}
