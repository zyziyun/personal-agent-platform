import type { browser as zh } from "../zh/browser.js";
export const browser: typeof zh = {
  lifecycle: {
    closed: "The browser lifecycle has shut down",
    errors: {
      disabled: "The browser lifecycle is not enabled",
      holders: "The browser is in use (a task, a viewer or a keep), so it was not released",
      shutdown: "The lifecycle has shut down, so the browser release was cancelled",
      snapshot_failed: "Couldn't take a browser snapshot, so the browser was kept running",
      snapshot_blocked: "The page state couldn't be saved safely, so the browser was not released",
      snapshot_incomplete: "The snapshot didn't cover every tab, so the browser was not released",
      snapshot_storage_missing:
        "The snapshot is missing cookies/local storage/IndexedDB, so the browser was not released, to keep you signed in",
      reconcile_failed: "Couldn't confirm the browser's real state, so the browser can't be used",
      restore_pending:
        "A snapshot hasn't been restored into the running browser yet, so the browser isn't released for now",
      transition_busy:
        "Another process is stopping or restoring the browser, so it isn't released for now; retrying automatically later",
      stop_failed: "Couldn't stop the browser; checking its real state",
      stop_unattributed: "Couldn't confirm which process owns the running browser, so it was not released",
      wake_failed: "Couldn't restore the browser; the snapshot is kept",
      runtime_error: "Browser lifecycle runtime error",
    },
    blocked: {
      ambiguous_duplicate_tabs:
        "Tabs with the same address couldn't be told apart, so the browser was kept; retrying automatically later",
      tab_identity_unverified:
        "A page changed or the connection failed while checking the tabs, so the browser was kept; retrying automatically later",
      tab_focus_unverified:
        "Couldn't confirm which tab was selected, so the browser was kept; retrying automatically later",
      tab_set_mismatch:
        "The browser's tabs don't match the tool's tab list, so the browser was kept; retrying automatically later",
      tab_target_not_unique: "A tab couldn't be identified uniquely, so the browser was kept",
      cdp_target_missing_id: "A tab has no runtime ID, so the browser was kept",
      dirty_input:
        "A page has unsubmitted input, so the browser was kept; it can be released automatically once the input is submitted or cleared",
      download_in_flight:
        "A download is still in progress, so the browser was kept; it can be released automatically once the download finishes",
      unsupported_scheme: "A page of a type that can't be restored yet is open, so the browser was kept",
      tab_error: "Couldn't read a page's state, so the browser was kept; retrying automatically later",
      storage_unavailable: "Couldn't save site storage, so the browser was kept to protect your sign-ins",
    },
  },
  runtime: {
    toolDirOwnership:
      "The browser tool directory must be managed by root and must not be replaceable by the sandbox user",
    toolDirUnreachable: (code: number, detail: string) =>
      `Couldn't check the browser tool directory; the sandbox may not be running or reachable (exit ${code}): ${detail}`,
    toolDirCreate: (detail: string) => `Couldn't create the browser tool directory: ${detail}`,
    scriptChmod: (detail: string) => `Couldn't set the permissions of the browser tool script: ${detail}`,
    storageChmod: (detail: string) => `Couldn't set the permissions of the browser storage script: ${detail}`,
    storageInstall: (detail: string) => `Couldn't install the browser storage dependency: ${detail}`,
  },
  tabs: {
    installFailed: (detail: string) => `Couldn't install the browser tab service: ${detail}`,
    startFailed: (detail: string) => `Couldn't start the browser tab service: ${detail}`,
    startTimeout: "The browser tab service didn't become ready in time after starting",
    noTab: "This tab has been closed or doesn't belong to this task",
    pageClosed: "This tab has been closed",
    inputUnavailable: "Browser input isn't available right now. Try again later.",
    unavailable: "The browser isn't available right now. Try again later.",
    noRequest: "This page isn't waiting for a sign-in",
    loginBusy: "The password manager is filling in the sign-in on this page. Please wait.",
    siteChanged: "The page is no longer on this site",
    siteChangedNotFilled: "The page is no longer on this site, so nothing was filled in",
    notHeld: (task: string) => `The task "${task}" is using this page. Tap "Take over" first.`,
    noHeldTab: 'First tap "Take over" on the task card for the page you want to use, then type here',
    tooLong: "You can type at most 2000 characters at a time",
    memoryTight:
      "Sandbox memory is tight, so no new tab is opened for now. Close the pages you no longer need in the browser's tab overview, then try again.",
    pageInUse: "A task is working in this page, so it cannot be closed for now",
    windowMissing: "The newly opened window wasn't found",
    loginNotPassword: (step: number, label: string, type: string) =>
      `Step ${step} (${label}) doesn't point at a password box (type=${type}); the password only goes into a password box`,
    loginStepFailed: (step: number, label: string, detail: string) => `Step ${step} (${label}) failed: ${detail}`,
    openedPage: "Page you opened",
    reopenedPage: "Reopened page",
    needsYou: "You need to do something in the browser",
    signIn: (site: string) => `Sign-in needed for ${site}`,
  },
};
