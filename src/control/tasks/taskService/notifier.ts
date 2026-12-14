import { DAILY_FEED, FEED_EMPTY, GADGET_PREFIX } from "./shared.js";
import type { TaskStore } from "./store.js";
import type { ScheduleBook } from "./scheduleBook.js";
import type { TaskView, TaskViews } from "./views.js";

/** Tells the phone about a task that finished, failed or needs an answer, when that is news for the person. */
export class TaskNotifier {
  /** Told when a task finishes, fails or needs an answer (phone notifications). */
  private notifier: ((task: TaskView) => void) | null = null;
  constructor(
    private readonly store: TaskStore,
    private readonly book: ScheduleBook,
    private readonly views: TaskViews,
  ) {}
  setNotifier(notifier: ((task: TaskView) => void) | null): void {
    this.notifier = notifier;
  }
  /** Tell the notifier about a status this task just reached, if it is news for the person. */
  notifyChange(id: string, before: string): void {
    const row = this.store.get(id);
    if (!row || row.status === before || row.merged_into) return;
    // Before the news goes out: a run that tips its schedule into a pause is told as that.
    if (row.schedule_id) this.book.pauseIfFailing(row.schedule_id);
    if (!this.notifier) return;
    // A daily feed with nothing to say stays silent on the phone.
    if (
      row.schedule_id &&
      FEED_EMPTY.test(row.result ?? "") &&
      this.store.scheduleRow(row.schedule_id)?.builtin === DAILY_FEED
    )
      return;
    // A scheduled check with nothing to tell does not ring either.
    if (this.views.quietRun(row)) return;
    // The gadget speaks its own answers; the phone stays quiet.
    if (row.client_message_id.startsWith(GADGET_PREFIX)) return;
    if (["completed", "failed", "unknown", "needs_input"].includes(row.status)) {
      try {
        this.notifier(this.views.view(row));
      } catch {
        /* a notification never breaks the task flow */
      }
    }
  }
}
