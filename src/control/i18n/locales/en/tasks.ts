import type { tasks as zh } from "../zh/tasks.js";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export const tasks: typeof zh = {
  errors: {
    badCursor: "Invalid page position",
    emptyMessage: "The message can't be empty",
    messageTooLarge: "The message or attachments are over the limit",
    gadgetTooLarge: "The message is over the limit",
    idTaken: "This message ID is already in use",
    idOtherTask: "This message ID already belongs to another task",
    relatedMissing: "The related task doesn't exist",
    notFound: "Task not found",
    stopSupplement:
      "The addition has already been sent, or whether it arrived still needs checking. To stop the work, stop the original task.",
    archiveOnlyUnknown:
      "Only a task whose result needs checking can be archived; stop a task that is still in progress",
    retryOnlyUnplanned: "Only a task whose assignment failed before it ran can be retried",
    planningFailed: (reason: string) =>
      `Assigning the task failed for now; nothing has run yet. Retry the assignment. (The dispatcher's answer was unusable: ${reason})`,
    planningFailedGeneric: "Assigning the task failed",
    runFailed: "The task failed to run",
    steeringAfterRestart:
      "Whether the addition sent before the restart arrived can't be confirmed. Check the task's result; it won't be sent again automatically.",
    supplementDependency: "A result this addition depends on didn't succeed. Check it before continuing.",
    supplementNeedsBrowser:
      "This addition needs the browser, which isn't back yet. The original task can carry on; restore the browser and send the addition again.",
    supplementRejected: (message: string) => `The addition wasn't accepted: ${message}`,
    supplementUnknown: "Whether the addition arrived needs checking; it won't be sent again automatically.",
    dependencyFailed:
      "A task this one depends on didn't finish successfully. Check its result and send a related follow-up; this won't continue automatically.",
  },
  quota: {
    exceeded: (at: string, hours: number) =>
      `You've used today's free usage, so service is paused. It comes back ${at} (in about ${hours} ${hours === 1 ? "hour" : "hours"}).`,
  },
  notes: {
    archived: "The result was never checked; you archived it.",
    supplementReceived: "Got your addition; the result is in the task that follows.",
    handedBack: "You handed the browser back; the task carries on in the task that follows.",
    gadget: "From the voice gadget, run directly.",
  },
  titleSeparator: ", ",
  conversations: {
    task: (title: string) => `Task: ${title}`,
    gadget: (title: string) => `Gadget: ${title}`,
    scheduled: (title: string) => `Scheduled: ${title}`,
  },
  waiting: {
    stopping: "Waiting for the original task to stop",
    stoppingMessage: (title: string) => `Carries on with this request once "${title}" has stopped.`,
    dependency: "Waiting on an earlier task",
    dependencyMessage: (title: string) => `Carries on once "${title}" is done.`,
    browser: "Waiting for the browser",
    files: "Waiting on files",
    busyMessage: (title: string | null, browser: boolean) =>
      `${title === null ? "Another task" : `"${title}"`} is using ${browser ? "the shared browser" : "the same files or shared environment"}; this carries on automatically when it's done.`,
    slot: "Waiting for a free slot",
    slotMessage: (n: number) =>
      `${plural(n, "task is", "tasks are")} already running; this starts automatically when a slot frees up.`,
    appending: "Adding to the task",
    appendingMessage: "Handing the addition to the original task.",
    starting: "Starting soon",
    startingMessage: "Ready to run; scheduling it now.",
  },
  planning: {
    unusable: "the format doesn't match",
    retried: (reason: string) => `The first answer was unusable: ${reason}; asked once more`,
    notJson: "the answer isn't JSON",
    missingTitle: "title is missing",
    notArrays: "related and dependencies must be arrays",
    badDecision: "decision must be new, steer or resume, with a taskId to continue",
    explicitMissing: "the task chosen by hand isn't in the list",
    unknownIds: (field: string, n: number) => `${field}: dropped ${plural(n, "id", "ids")} not in the list`,
    appendNotId: "appendTo isn't an id; made it a new task",
    steerFinished: "steer points at a finished turn; changed to resume",
    appendFinished: "appendTo points at a finished task; kept as related background",
    appendUnknown: "appendTo isn't in the list; made it a new task",
    resumeUnknown: "resume isn't in the list; ignored",
    resumeActive: "resume points at a task in progress; changed to an append",
    resumeStatus: (status: string) => `resume points at a ${status} task; kept as related background`,
    resumeAndAppend: "both resume and appendTo given; kept appendTo",
    noSchedules: "scheduled tasks can't be created here",
    emptyScheduleInstruction: "schedule.instruction must not be empty",
    updateNeedsSchedule: "scheduleAction update also needs the complete changed schedule",
    badScheduleAction: "scheduleAction is invalid; ignored",
    scheduleIsNew: "a scheduled task neither appends nor resumes; handled as a new task",
    staleResources: "ignored invalid or too many old resource hints",
    clarificationTrimmed: "clarification over 200 characters; shortened",
    clarificationNotText: "clarification isn't text; ignored",
    relatedTrimmed: (n: number, max: number) => `related had ${n}; kept ${max}`,
    optionsNotList: "options isn't a list; ignored",
    optionsTrimmed: "more than 5 options; kept the first 5",
    optionsTooFew: "fewer than 2 valid options; ignored",
  },
  schedules: {
    deleted: "Scheduled task deleted",
    feedTitle: "Daily feed",
    feedInstruction: "Based on your past tasks, gather what you may find interesting today and the reminders you need",
    notFound: "Scheduled task not found",
    ended: "This scheduled task has ended",
    stillRunning: "The last run hasn't finished yet; try again once it has",
    emptyTitle: "title must not be empty",
    emptyInstruction: "instruction must not be empty: say what each run does",
    builtinFeed: (title: string) =>
      `"${title}" is the built-in daily feed; change it with the feed settings (feed_update), not here`,
    limitReached: (active: number, max: number) =>
      `No scheduled task created: ${plural(active, "scheduled task is", "scheduled tasks are")} already active (the limit is ${max}). Pause or delete the ones you don't need on the Scheduled tasks page first.`,
    limitRestart: (active: number, max: number) =>
      `${plural(active, "scheduled task is", "scheduled tasks are")} already active (the limit is ${max}), so this ended one can't start again. Pause or delete the ones you don't need first.`,
    created: (title: string, rule: string, timezone: string, next: string) =>
      `Created the scheduled task "${title}": ${rule} (${timezone} time), next run ${next}.`,
    eachRun: (instruction: string) => `Each run will: ${instruction}`,
    manageHint: "You can pause it, run it now or delete it on the Scheduled tasks page, or just tell me.",
    createdRunningNow: (rule: string, next: string) =>
      `Created a scheduled task (${rule}, next ${next}); running it once now.`,
    updated: (title: string, rule: string, timezone: string, when: string) =>
      `Updated the scheduled task "${title}": ${rule} (${timezone} time). ${when}`,
    updatedPaused: "It's paused for now; once resumed it runs at the new times.",
    updatedDone: "It has no next run.",
    updatedNext: (next: string) => `Next run ${next}.`,
    notUpdated: (error: string) => `The scheduled task wasn't changed: ${error}`,
    missing: "Couldn't find this scheduled task; it may have been deleted.",
    builtinClosed: (title: string) =>
      `"${title}" is a built-in scheduled task, so I turned it off for you. Tell me when you want it back, or turn it on again on the Scheduled tasks page.`,
    cancelled: (title: string) => `Cancelled the scheduled task "${title}"; it won't run again.`,
    paused: (title: string) =>
      `Paused the scheduled task "${title}". Tell me when you need it, or resume it on the Scheduled tasks page.`,
    noNextRun: (title: string) =>
      `The scheduled task "${title}" has no next run left (its time or end date has passed), so it wasn't resumed.`,
    resumed: (title: string, next: string) => `Resumed the scheduled task "${title}"; next run ${next}.`,
    runDescription: (rule: string) => `An automatic run of a scheduled task (${rule}).`,
    conditional:
      "Before each run its condition is checked in your sandbox; it runs (and uses the model) only when the condition is met.",
    invalid: {
      notObject: "schedule must be an object",
      kind: (kinds: string) => `schedule.kind must be one of ${kinds}`,
      everyMinutes: (min: number, max: number) => `schedule.everyMinutes must be a whole number from ${min} to ${max}`,
      dates: (max: number) => `schedule.dates must be 1 to ${max} "YYYY-MM-DD HH:MM" values`,
      badDate: (value: string) => `"${value}" in schedule.dates isn't a valid "YYYY-MM-DD HH:MM"`,
      times: (max: number) => `schedule.times must be 1 to ${max} HH:MM times (24-hour)`,
      at: "schedule.at must be HH:MM (24-hour)",
      date: "schedule.date must be a valid YYYY-MM-DD",
      weekdays: "schedule.weekdays must be an array of 1-7 (1=Monday)",
      monthDay: "schedule.monthDay must be 1-31",
      maxRuns: "schedule.maxRuns must be a whole number from 1 to 1000, or null",
      until: "schedule.until must be a valid YYYY-MM-DD or null",
      conditionNotObject: "condition must be an object with language and code, or null to remove it",
      conditionLanguage: (languages: string) => `condition.language must be one of ${languages}`,
      conditionCode: (max: number) => `condition.code must be 1 to ${max} characters`,
      past: "That time has already passed",
      allPast: "All of these times have already passed",
      noNext: "This rule has no next run left (its end date has passed)",
    },
    rule: {
      once: (date: string, at: string) => `${date}, ${at} (once)`,
      dates: (shown: string[], more: boolean, total: number) =>
        `${shown.join(", ")}${more ? " and more" : ""} (${total === 1 ? "once" : `${total} times`})`,
      daily: (times: string[]) => `Every day at ${times.join(", ")}`,
      weekly: (days: string[], times: string[]) => `Every ${days.join(", ")} at ${times.join(", ")}`,
      monthly: (day: number, times: string[]) => `Monthly on day ${day} at ${times.join(", ")}`,
      hours: (n: number) => (n === 1 ? "Every hour" : `Every ${n} hours`),
      minutes: (n: number) => `Every ${n} minutes`,
      maxRuns: (n: number) => `, ${plural(n, "run", "runs")}`,
      until: (date: string) => `, until ${date}`,
    },
    weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    monthDay: (month: number, day: number) => monthDay.format(Date.UTC(2000, month - 1, day)),
    when: (date: string, weekday: string, time: string) => `${weekday}, ${date}, ${time}`,
  },
};
