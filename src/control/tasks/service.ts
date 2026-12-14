import { runInLocaleOr, t } from "../i18n/index.js";
import { SCHEDULE_TICK_MS, TERMINAL } from "./taskService/shared.js";
import { TaskHistorySearch } from "./taskService/historySearch.js";

export {
  feedTimeFor,
  SCHEDULE_MAX_FAILURES,
  ScheduleNotFoundError,
  TaskCursorError,
  type TaskInput,
} from "./taskService/shared.js";

/**
 * The task service. Its behaviour is split into layers under ./taskService, each
 * extending the one below: core, scheduleRuns, submit, supplements, planner, dispatch,
 * recovery and historySearch. This class only starts and stops it.
 */
export class TaskService extends TaskHistorySearch {
  init(): void {
    // AgentManager reconciles in-flight turns before this runs. Never replay an
    // executor with uncertain side effects. Unsubmitted planning is safe to resume.
    this.db
      .prepare("UPDATE tasks SET status='merge_unknown',error=? WHERE status='steering'")
      .run(t().tasks.errors.steeringAfterRestart);
    // Listening first: a task a restart cut off carries on in a new turn right here.
    this.agent.events.on("event", this.onEvent);
    for (const row of this.rows()) {
      if (row.turn_id && !row.merged_into && !TERMINAL.has(row.status)) this.syncTurn(row);
    }
    this.schedule();
    this.ensureDailyFeed();
    // Timers keep the language of whatever started them: scheduled runs are written in the account's.
    this.ticker = setInterval(
      () =>
        runInLocaleOr(
          () => this.locale(),
          () => this.runDueSchedules(),
        ),
      SCHEDULE_TICK_MS,
    );
    this.ticker.unref?.();
    this.runDueSchedules();
  }
  close(): void {
    this.closed = true;
    this.agent.events.off("event", this.onEvent);
    if (this.ticker) clearInterval(this.ticker);
  }
}
