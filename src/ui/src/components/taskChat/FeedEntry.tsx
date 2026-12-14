import type { ReactNode, RefObject } from "react";
import type { Task } from "../../types";
import { t as i18n } from "../../i18n";
import { AttachmentCards, MessageFileCards } from "../Chat";
import { DraftReply } from "../DraftReply";
import { Markdown } from "../Markdown";
import { MessagePreview } from "../MessagePreview";
import { MessageTime, TaskDuration } from "../MessageTime";
import { TaskBrowser } from "../TaskBrowser";
import { TaskUserBrowser } from "../TaskUserBrowser";
import { VaultPrompt } from "../VaultPrompt";
import { ThumbIcon, labels, terminal, type FeedItem } from "./shared";

/** One entry of the feed: a task's message with its progress card, or its report (being written, or done). */
export function FeedEntry({
  entry: { task: t, report, at },
  i,
  feed,
  progressAt,
  renderProgress,
  draftOf,
  keepLatest,
  onOpenLink,
  setPreview,
  choose,
  choosing,
  replyTo,
  ownsBrowser,
  onRevealBrowser,
  now,
  retryTask,
  quoteTask,
  onDetails,
  ratings,
  vote,
  adopted,
  tasks,
  debug,
  setDispatchLogFor,
}: {
  entry: FeedItem;
  i: number;
  feed: FeedItem[];
  progressAt: Map<string, Task>;
  renderProgress: (t: Task) => ReactNode;
  draftOf: (t: Task) => string | null;
  keepLatest: () => void;
  onOpenLink: (url: string) => void;
  setPreview: (path: string) => void;
  choose: (t: Task, option: string) => Promise<void>;
  choosing: Record<string, string>;
  replyTo: (t: Task) => Task | undefined;
  ownsBrowser: (t: Task) => boolean;
  onRevealBrowser: () => void;
  now: number;
  retryTask: (t: Task) => Promise<void>;
  quoteTask: (task: Task) => void;
  onDetails: (task: Task) => void;
  ratings: Record<string, "up" | "down">;
  vote: (task: Task, rating: "up" | "down") => void;
  adopted: RefObject<Set<string>>;
  tasks: Task[];
  debug: boolean;
  setDispatchLogFor: (id: string) => void;
}) {
  // Right under its own progress card (the card is the last thing in its entry): one block, so the title is not said twice.
  const follows =
    report &&
    !terminal.has(t.status) &&
    i > 0 &&
    !feed[i - 1].report &&
    progressAt.get(feed[i - 1].task.id)?.id === t.id;
  return report && !terminal.has(t.status) ? (
    <article
      className={`msg assistant task-report drafting${follows ? " follows-progress" : ""}`}
      key={`${t.id}:report`}
      data-task-id={t.id}
      data-at={at}
      aria-busy="true"
    >
      <div className="task-report-heading">
        {!follows && <span className="task-report-title">{t.title}</span>}
        {t.schedule && <span className="schedule-badge">{i18n.feed.report.schedule(t.schedule.rule)}</span>}
        <span className="muted tiny">{i18n.feed.report.writing}</span>
      </div>
      <MessagePreview title={t.title}>
        <DraftReply text={draftOf(t)!} onGrow={keepLatest} onOpenLink={onOpenLink} onOpenFile={setPreview} />
      </MessagePreview>
    </article>
  ) : report ? (
    <article
      className={`msg assistant task-report ${t.status}`}
      key={`${t.id}:report`}
      data-task-id={t.id}
      data-at={at}
    >
      <div className="task-report-heading">
        <span className="task-report-title">{t.title}</span>
        {t.schedule && <span className="schedule-badge">{i18n.feed.report.schedule(t.schedule.rule)}</span>}
        {t.support && <span className="schedule-badge">{i18n.feed.report.support}</span>}
        <span className="muted tiny">{labels[t.status]}</span>
      </div>
      <MessagePreview title={t.title}>
        <Markdown
          source={
            t.result || (t.status === "completed" ? i18n.feed.report.noResult : t.error || labels[t.status] || t.status)
          }
          onOpenLink={onOpenLink}
          onOpenFile={setPreview}
          choices={{
            onChoose: (option) => void choose(t, option),
            chosen: choosing[`${t.id}:${t.revision}`] ?? replyTo(t)?.text ?? null,
          }}
        />
        {t.result && <MessageFileCards text={t.result} onOpen={setPreview} onOpenLink={onOpenLink} />}
        {t.error && t.result && <p className="error">{t.error}</p>}
        {t.schedule?.autoPaused && (
          <p className="schedule-paused-note" role="note">
            {i18n.feed.schedulePaused(t.schedule.autoPaused)}
          </p>
        )}
      </MessagePreview>
      {ownsBrowser(t) && (
        <>
          <VaultPrompt task={t} />
          <TaskBrowser task={t} onReveal={onRevealBrowser} />
        </>
      )}
      {t.userBrowser && !t.mergedInto && <TaskUserBrowser task={t} />}
      <div className="message-meta">
        <MessageTime at={t.completedAt} now={now} />
        <TaskDuration task={t} now={now} />
      </div>
      <div className="task-actions">
        {/* Until something follows it up: a retry (or any reply) then carries the task on. */}
        {t.status === "failed" && !replyTo(t) && (
          <button
            className="ghost tiny task-retry"
            disabled={!!choosing[`${t.id}:${t.revision}`]}
            onClick={() => void retryTask(t)}
            aria-label={i18n.feed.actions.retryLabel(t.title)}
          >
            {i18n.feed.actions.retry}
          </button>
        )}
        <button className="ghost tiny" onClick={() => quoteTask(t)} aria-label={i18n.feed.actions.quoteLabel(t.title)}>
          {i18n.feed.actions.quote}
        </button>
        <button className="ghost tiny" onClick={() => onDetails(t)}>
          {i18n.feed.actions.details}
        </button>
        {/* Out of the way at the end of the row; 👎 also leads to reporting the reply, if the person wants. */}
        {t.result && !t.support && (
          <span className="message-feedback">
            <button
              className="feedback-button"
              aria-pressed={ratings[t.id] === "up"}
              aria-label={i18n.feed.actions.helpful}
              title={i18n.feed.actions.helpful}
              onClick={() => vote(t, "up")}
            >
              <ThumbIcon down={false} />
            </button>
            <button
              className="feedback-button"
              aria-pressed={ratings[t.id] === "down"}
              aria-label={i18n.feed.actions.notHelpful}
              title={i18n.feed.actions.notHelpful}
              onClick={() => vote(t, "down")}
            >
              <ThumbIcon down />
            </button>
          </span>
        )}
      </div>
    </article>
  ) : (
    <div
      className={`task-entry${adopted.current.has(t.id) ? " adopted" : ""}`}
      key={t.id}
      data-task-id={t.id}
      data-at={at}
    >
      {t.schedule ? (
        <div className="schedule-run-note" role="note">
          {i18n.feed.scheduleRun(t.schedule.title, t.schedule.rule)}
          <MessageTime at={t.createdAt} now={now} />
        </div>
      ) : t.support ? (
        <div className="schedule-run-note" role="note">
          {i18n.feed.supportNote}
          <MessageTime at={t.createdAt} now={now} />
        </div>
      ) : t.handBack ? (
        <div className="schedule-run-note" role="note">
          {i18n.feed.handBackNote}
          <MessageTime at={t.createdAt} now={now} />
        </div>
      ) : (
        <article className="msg user">
          <MessagePreview title={i18n.feed.userMessage} user>
            {t.relatedTaskId && (
              <small className="muted">
                {i18n.feed.quoted(
                  t.relatedTaskTitle ??
                    tasks.find((task) => task.id === t.relatedTaskId)?.title ??
                    i18n.feed.earlierTask,
                )}
              </small>
            )}
            <p>{t.text}</p>
            {t.attachments.length > 0 && <AttachmentCards attachments={t.attachments} onOpen={setPreview} />}
            <div className="message-meta">
              <MessageTime at={t.createdAt} now={now} />
            </div>
          </MessagePreview>
        </article>
      )}
      {t.mergedInto && (
        <div className="task-supplement">
          <button className="ghost tiny" onClick={() => onDetails(t)}>
            {(t.status === "merged"
              ? i18n.feed.supplement.merged
              : t.status === "merging" || t.status === "steering"
                ? i18n.feed.supplement.merging
                : t.status === "interrupted"
                  ? i18n.feed.supplement.cancelled
                  : i18n.feed.supplement.check)(t.mergedTitle ?? "")}
          </button>
          {t.waitReason && <p className="tiny">{t.waitReason.message}</p>}
          {t.error && <p className="tiny error">{t.error}</p>}
        </div>
      )}
      {debug && (
        <div className="task-actions debug-actions">
          <button
            className="ghost tiny"
            onClick={() => setDispatchLogFor(t.id)}
            aria-label={i18n.feed.actions.dispatchLogLabel(t.title)}
          >
            {i18n.feed.actions.dispatchLog}
          </button>
        </div>
      )}
      {progressAt.get(t.id) && renderProgress(progressAt.get(t.id)!)}
    </div>
  );
}
