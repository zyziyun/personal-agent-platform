import type { feed as zh } from "../zh/feed";

export const feed: typeof zh = {
  waiting: {
    approvals: "Needs your OK",
    browser: "Needs you in the browser",
    blocked: "Needs more info",
    input: "Needs your input",
  },
  status: {
    planning: "In progress",
    needs_input: "Waiting for your input",
    planning_failed: "Assignment failed",
    waiting: "Waiting on dependencies or resources",
    queued: "Queued",
    running: "In progress",
    stopping: "Stopping…",
    completed: "Done",
    failed: "Failed",
    interrupted: "Stopped",
    unknown: "Result needs checking",
    blocked: "Needs more info",
  },
  errors: {
    notUploaded: (names: string) => `${names} didn't upload`,
    retry: (message: string) => `${message} (you can try again)`,
    upload: (name: string, message: string) => `${name}: ${message}`,
    tooManyFiles: (max: number, taken: number) =>
      `A message can carry at most ${max} attachments; the first ${taken} were added`,
    uploadFailed: "Upload failed",
  },
  progress: {
    needsConfirm: "Needs your OK",
    needsBrowser: "Needs you in the browser",
    expand: (title: string) => `Expand task: ${title}`,
  },
  question: {
    label: "Needs your input",
    hintForm: "Fill it in and submit, or just type below",
    hintOptions: "Tap one, or just type below",
    hintText: "Just type your reply below",
  },
  phoneDone: "I've finished on the phone. Please continue.",
  actions: {
    quote: "Quote task",
    helpful: "Helpful",
    notHelpful: "Not helpful",
    quoteLabel: (title: string) => `Quote task: ${title}`,
    retryPlanning: "Retry assignment",
    retry: "Retry",
    retryLabel: (title: string) => `Retry task: ${title}`,
    stop: "Stop task",
    details: "View steps",
    dispatchLog: "Dispatch log",
    dispatchLogLabel: (title: string) => `Dispatch log: ${title}`,
  },
  head: {
    title: "Main chat",
    awaitingInput: (n: number) => `${n} need${n === 1 ? "s" : ""} your input`,
    awaitingBrowser: (n: number) => `${n} need${n === 1 ? "s" : ""} you in the browser`,
    active: (n: number) => `${n} in progress`,
    idle: "Ready when you are",
    connecting: "Connecting…",
  },
  older: {
    retry: "Couldn't load earlier tasks. Tap to retry",
    loading: "Loading earlier tasks…",
  },
  empty: {
    title: "Hi, I'm Personal Agent",
    titleFor: (name: string) => `Hi ${name}, I'm Personal Agent`,
    beta: "Limited-time beta · GPT-6.2 Sol free to use",
    body: "Tell me what you need done; I'll do it on my own computer.",
    hint: "Tap one to try, or just say it:",
    features: [
      {
        icon: "sharepages",
        title: "Sharepages mini apps",
        body: "A budget tracker, sign-up form or poll from one sentence, shared as a link",
        prompt:
          "Make me a family budget mini app: add income and expenses, see monthly totals, and publish it as a link my family and I can all use.",
      },
      {
        icon: "knowledge",
        title: "Shared knowledge base",
        body: "Shared with family or a team; everyone's AI can look things up and add to it",
        prompt:
          "Set up a shared family knowledge base for everyone's food preferences, allergies and favorite places, then give me an invitation link to send to my family.",
      },
      {
        icon: "sun",
        title: "Photo retouching",
        body: "Light, color and sky fixed, every face kept as it is",
        prompt:
          "Retouch a portrait photo for me: brighter and clearer, the sky not blown out, skin a little softer, but keep the faces exactly as photographed, no AI redrawing. I'll send you the photo now.",
      },
    ],
    starters: [
      {
        label: "Research into a spreadsheet",
        prompt:
          "Look up 4 popular noise-cancelling earbuds online (price, battery life, what reviews say about the noise cancelling), put it all in an Excel file for me, and recommend the best value.",
      },
      {
        label: "Watch a price",
        prompt:
          "Check the current price of the iPhone 17 Pro on Apple's website and tell me, then check again every morning and let me know if it drops.",
      },
    ],
  },
  report: {
    schedule: (rule: string) => `Scheduled · ${rule}`,
    support: "Support",
    noResult: "The task finished without a text result. Open the details to check.",
    writing: "Writing the reply",
  },
  scheduleRun: (title: string, rule: string) => `Scheduled task "${title}" ran automatically · ${rule} · `,
  schedulePaused: (n: number) =>
    `This scheduled task did not finish ${n} times in a row, so it paused itself and uses nothing more. Change the request on the Scheduled tasks page, then resume it.`,
  supportNote: "A message from support · ",
  handBackNote: "You handed the browser back, so the task carried on · ",
  handBackSummary: "You handed the browser back, so the task carried on",
  userMessage: "Your message",
  quoted: (title: string) => `Quoting: ${title}`,
  earlierTask: "an earlier task",
  supplement: {
    merged: (title: string) => `Added to: ${title}`,
    merging: (title: string) => `Adding to: ${title}`,
    cancelled: (title: string) => `Addition cancelled: ${title}`,
    check: (title: string) => `Addition needs checking: ${title}`,
  },
  outgoing: {
    uploading: "Uploading attachments",
    sending: "Sending…",
    unsent: "Not sent",
    failed: "Couldn't send",
    retry: "Retry",
    edit: "Edit",
  },
  needsYou: {
    label: "Tasks waiting on you",
    bubble: (kind: string, title: string) => `${kind}: ${title}. Tap to view`,
  },
  toLatest: "Jump to latest",
  reference: {
    label: "Quoting task",
    cancel: "Remove quoted task",
  },
  composer: {
    placeholder: "Give me a task…",
    placeholderReference: "Add to this task…",
  },
  pills: {
    pickTask: "Choose a task to view",
    viewTask: "View this task",
  },
  quota: {
    near: (percent: number, at: string) => `You've used ${percent}% of today's free usage. It resets ${at}.`,
    used: (at: string) => `Today's free usage is used up. It comes back ${at}.`,
    ok: "OK",
  },
};
