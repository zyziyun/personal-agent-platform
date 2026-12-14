import type { userBrowser as zh } from "../zh/userBrowser";

export const userBrowser: typeof zh = {
  task: {
    states: {
      request: "Needs you in AI Chrome",
      human: "You're using AI Chrome",
      ai: "AI is using Chrome on your Mac",
      done: "AI Chrome on your Mac",
    },
    group: (label: string) => `AI Chrome: ${label}`,
    takeOver: "Take over",
    done: "Done, continue",
    handBack: "Hand back to AI",
    operate: "Operate",
    view: "View",
    showPreview: (place: string) => `Show ${place}`,
    hidePreview: (place: string) => `Hide ${place}`,
    shotAlt: (place: string) => `Picture of ${place}`,
    openLabel: "Open the live view",
    unavailable: "No picture right now: that Mac is offline, or its AI Chrome hasn't started.",
    pausedHint: "The AI is paused on this page. When you're done, tap Hand back to AI.",
    requestHint:
      "Tap Take over to do this step here (signing in, for example), then tap Done, continue. Sign-ins stay saved in AI Chrome.",
    continueHint:
      "Do what's needed in this page and hand it back to the AI: the task carries on by itself, no reply needed.",
    dialog: "AI Chrome on your Mac",
    close: "Close",
    failed: "That didn't work",
  },
  mac: {
    address: "Address",
    placeholder: "Type an address to open in AI Chrome on your Mac",
    open: "Open",
    opening: "Opening…",
    pages: "Pages in AI Chrome",
    yours: "Yours",
    other: "Other",
    human: "You're using it",
    task: (title: string) => (title ? `Task: ${title}` : "Task"),
    close: (place: string) => `Close ${place}`,
    loading: "Reading AI Chrome on your Mac…",
    unlinked:
      "No Mac is linked yet. On a Mac with the Personal Agent app, open Phone → Phones and browser on a Mac and link it; the AI then uses a Chrome of its own on that Mac.",
    linkMac: "Link a Mac",
    offline: "The linked Mac is offline: the app on it is closed, or the Mac is asleep.",
    unavailable: "AI Chrome didn't start on the Mac: that Mac needs Google Chrome installed.",
    empty:
      "No pages are open. Pages the AI opens for its tasks show up here; you can also type an address above and sign in to the sites the AI will use first. Sign-ins stay saved.",
    taskWatch: (title: string) =>
      title
        ? `This page belongs to the task “${title}”: view only. Tap Take over to use it.`
        : "This page belongs to a task: view only. Tap Take over to use it.",
    note: "The AI's own Chrome: it runs in the background on your Mac, with no pop-ups, stays off your screen, and never touches your own Chrome.",
    failed: "That didn't work",
  },
  screen: {
    connecting: "Connecting to AI Chrome on your Mac…",
    reconnecting: "Disconnected, reconnecting…",
    unavailable: "AI Chrome isn't available right now",
    watchHint: "View only: pinch to zoom, drag to look around. Take over to use the page.",
    actHint: "Tap to click · drag to scroll · long-press and drag to move · pinch to zoom · double-tap to zoom in",
    typingHint: "Typing goes straight into the page",
    keyboardLabel: "Type into the page with the keyboard",
    page: "Page view",
    toolbar: "Page controls",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    enter: "Enter",
    backspace: "Backspace",
    tab: "Tab",
    escape: "Esc",
    textPlaceholder: "Type text to send to the page's focused field",
    textLabel: "Text to send to the page",
    send: "Send",
  },
};
