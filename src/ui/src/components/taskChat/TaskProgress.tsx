import { api } from "../../api";
import type { Task } from "../../types";
import { t as i18n } from "../../i18n";
import { MessageFileCards } from "../Chat";
import { ChoiceList } from "../ChoiceList";
import { FormCard } from "../FormCard";
import { Markdown } from "../Markdown";
import { MessagePreview } from "../MessagePreview";
import { TaskDuration } from "../MessageTime";
import { TaskBrowser } from "../TaskBrowser";
import { TaskPhone } from "../TaskPhone";
import { TaskUserBrowser } from "../TaskUserBrowser";
import { VaultPrompt } from "../VaultPrompt";
import { labels, terminal, turnOf } from "./shared";

/** The progress card of a task still under way: what it is doing, what it asks, and its actions. */
export function progressRenderer({
  draftOf,
  onDetails,
  onOpenLink,
  setPreview,
  choosing,
  choose,
  ownsBrowser,
  onRevealBrowser,
  now,
  quoteTask,
  act,
}: {
  draftOf: (t: Task) => string | null;
  onDetails: (task: Task) => void;
  onOpenLink: (url: string) => void;
  setPreview: (path: string) => void;
  choosing: Record<string, string>;
  choose: (t: Task, option: string) => Promise<void>;
  ownsBrowser: (t: Task) => boolean;
  onRevealBrowser: () => void;
  now: number;
  quoteTask: (task: Task) => void;
  act: (operation: () => Promise<unknown>) => Promise<void>;
}) {
  return (t: Task) => {
    // Its answer is being written below it: the card steps back to its title, time and actions.
    const writing = draftOf(t) !== null;
    return (
      <div
        data-progress-for={t.id}
        className={`task-progress turn-${turnOf(t)} ${t.status === "running" || t.status === "planning" ? "active" : ""} ${t.status === "needs_input" ? "needs-input" : ""}${writing ? " writing" : ""}`}
      >
        {(() => {
          const summary = (
            <>
              <span className={`dot ${t.approvals || t.browser?.request ? "warn" : ""}`} />
              <span className="task-progress-label">
                {t.approvals
                  ? i18n.feed.progress.needsConfirm
                  : t.browser?.request && t.status === "running"
                    ? i18n.feed.progress.needsBrowser
                    : (t.waitReason?.label ?? labels[t.status] ?? t.status)}
              </span>
              <span className="task-progress-title">{t.title}</span>
            </>
          );
          // Still being dispatched (or dispatch failed): nothing has run yet, so there are no details to open.
          return t.status === "planning" || t.status === "planning_failed" ? (
            <div className="task-summary">{summary}</div>
          ) : (
            <button
              className="task-summary"
              onClick={() => onDetails(t)}
              aria-label={i18n.feed.progress.expand(t.title)}
            >
              {summary}
              <span aria-hidden>›</span>
            </button>
          );
        })()}
        {t.waitReason && <p className="task-intro task-wait-reason">{t.waitReason.message}</p>}
        {/* What the executor wrote before its question (a draft to review, what it found so far): the question is about it. */}
        {t.status === "needs_input" && t.result && (
          <div className="task-question-context">
            <MessagePreview title={t.title}>
              <Markdown source={t.result} onOpenLink={onOpenLink} onOpenFile={setPreview} />
              <MessageFileCards text={t.result} onOpen={setPreview} onOpenLink={onOpenLink} />
            </MessagePreview>
          </div>
        )}
        {t.status === "needs_input" && t.clarification && (
          <div className="task-question" role="status" aria-label={i18n.feed.question.label}>
            <div className="task-question-heading">
              <span aria-hidden="true">?</span>
              <strong>{i18n.feed.question.label}</strong>
            </div>
            <p>{t.clarification}</p>
            {t.form ? (
              <FormCard
                spec={t.form}
                embedded
                sent={choosing[`${t.id}:${t.revision}`] ?? null}
                onSubmit={(text) => void choose(t, text)}
              />
            ) : t.options?.length ? (
              <ChoiceList
                options={t.options}
                chosen={choosing[`${t.id}:${t.revision}`] ?? null}
                onChoose={(option) => void choose(t, option)}
              />
            ) : null}
            <span className="task-question-hint">
              {t.form
                ? i18n.feed.question.hintForm
                : t.options?.length
                  ? i18n.feed.question.hintOptions
                  : i18n.feed.question.hintText}
            </span>
          </div>
        )}
        {/* Only what the executor said last: each new word replaces the one before, in place. */}
        {!!t.messages?.length && ["running", "stopping"].includes(t.status) && !writing && (
          <div className="task-intro task-messages">
            <Markdown
              key={t.messages.length}
              source={t.messages.at(-1)!}
              onOpenLink={onOpenLink}
              onOpenFile={setPreview}
            />
          </div>
        )}
        {ownsBrowser(t) && (
          <>
            <VaultPrompt task={t} />
            <TaskBrowser task={t} onReveal={onRevealBrowser} />
          </>
        )}
        {t.userBrowser && !t.mergedInto && !terminal.has(t.status) && <TaskUserBrowser task={t} />}
        {t.phone && !t.mergedInto && ["needs_input", "queued", "running", "stopping"].includes(t.status) && (
          <TaskPhone task={t} onDone={() => void choose(t, i18n.feed.phoneDone)} />
        )}
        <TaskDuration task={t} now={now} />
        {t.error && <p className="tiny">{t.error}</p>}
        <div className="task-actions">
          <button
            className="ghost tiny"
            onClick={() => quoteTask(t)}
            aria-label={i18n.feed.actions.quoteLabel(t.title)}
          >
            {i18n.feed.actions.quote}
          </button>
          {t.status === "planning_failed" ? (
            <button className="ghost tiny" onClick={() => void act(() => api.retryTaskPlanning(t.id))}>
              {i18n.feed.actions.retryPlanning}
            </button>
          ) : t.status === "blocked" ? null : (
            <button
              className="ghost tiny"
              disabled={t.status === "stopping"}
              onClick={() => void act(() => api.stopTask(t.id))}
            >
              {i18n.feed.actions.stop}
            </button>
          )}
        </div>
      </div>
    );
  };
}
