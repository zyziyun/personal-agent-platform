import type { feed as zh } from "../zh/feed";
export const feed: typeof zh = {
  waiting: {
    approvals: "等你確認",
    browser: "等你操作瀏覽器",
    blocked: "需要補充",
    input: "等你補充",
  },
  status: {
    planning: "在辦",
    needs_input: "等待你補充",
    planning_failed: "分配失敗",
    waiting: "等待依賴或資源",
    queued: "排隊中",
    running: "在辦",
    stopping: "正在停止…",
    completed: "已完成",
    failed: "執行失敗",
    interrupted: "已停止",
    unknown: "結果待核對",
    blocked: "需要補充",
  } as Record<string, string>,
  errors: {
    notUploaded: (names: string) => `${names} 沒傳上去`,
    retry: (message: string) => `${message}（可以再點一次）`,
    upload: (name: string, message: string) => `${name}：${message}`,
    tooManyFiles: (max: number, taken: number) => `一次最多傳 ${max} 個附件，已加入前 ${taken} 個`,
    uploadFailed: "上傳失敗",
  },
  progress: {
    needsConfirm: "需要你確認",
    needsBrowser: "需要你操作瀏覽器",
    expand: (title: string) => `展開任務：${title}`,
  },
  question: {
    label: "需要你補充",
    hintForm: "填好後提交，或直接在下方輸入",
    hintOptions: "點選一個，或直接在下方輸入",
    hintText: "直接在下方輸入回覆即可",
  },
  /** Sent as the person's reply once they finished on the phone. */
  phoneDone: "我已在手機上操作完成，請繼續。",
  actions: {
    quote: "引用任務",
    helpful: "有幫助",
    notHelpful: "沒幫助",
    quoteLabel: (title: string) => `引用任務：${title}`,
    retryPlanning: "重試分配",
    retry: "重試",
    retryLabel: (title: string) => `重試任務：${title}`,
    stop: "停止該任務",
    details: "檢視過程",
    dispatchLog: "派單日誌",
    dispatchLogLabel: (title: string) => `派單日誌：${title}`,
  },
  head: {
    title: "主對話",
    awaitingInput: (n: number) => `${n} 件等你補充`,
    awaitingBrowser: (n: number) => `${n} 件等你操作瀏覽器`,
    active: (n: number) => `${n} 件在辦`,
    idle: "隨時可以交給我",
    connecting: "正在連線…",
  },
  older: {
    retry: "更早的任務沒載入出來，點此重試",
    loading: "正在載入更早的任務…",
  },
  empty: {
    title: "你好，我是 Personal Agent",
    titleFor: (name: string) => `${name}，你好，我是 Personal Agent`,
    beta: "限時內測 · GPT-6.2 Sol 免費使用",
    body: "要辦的事直接告訴我，我在自己的電腦上替你辦好。",
    hint: "點一個試試，或直接說：",
    features: [
      {
        icon: "sharepages",
        title: "Sharepages 小程式",
        body: "一句話做出記帳本、報名表，發連結就能用",
        prompt: "幫我做一個家庭記帳小程式：可以記收入和支出、按月看統計，發布成連結，我和家人都能打開記帳。",
      },
      {
        icon: "knowledge",
        title: "共享知識庫",
        body: "和家人、團隊共用，大家的 AI 都能查能記",
        prompt: "幫我建一個家庭共享知識庫，記全家人的飲食偏好、過敏和常去的店，再產生一個邀請連結，我傳給家人加入。",
      },
      {
        icon: "sun",
        title: "照片精修",
        body: "調光調色、壓住天空，人還是原來的樣子",
        prompt:
          "幫我精修一張人像照片：整體調亮、更通透，天空別過曝，皮膚稍微柔和一點，但臉和五官保持原樣，不要 AI 重畫。我這就把照片傳給你。",
      },
    ],
    starters: [
      {
        label: "查資料做成表格",
        prompt:
          "上網查 4 款熱門降噪耳機的價格、電池續航力和降噪評價，整理成一個 Excel 表格檔案傳給我，再推薦一款最划算的。",
      },
      {
        label: "幫我盯價格",
        prompt: "去 Apple 官網查一下 iPhone 17 Pro 現在的價格告訴我，之後每天早上再查一次，降價了就提醒我。",
      },
    ],
  },
  report: {
    schedule: (rule: string) => `排程 · ${rule}`,
    support: "客服",
    noResult: "任務已結束，但沒有回傳文字結果，請開啟詳情核對。",
    writing: "正在回覆",
  },
  scheduleRun: (title: string, rule: string) => `排程任務「${title}」自動執行 · ${rule} · `,
  schedulePaused: (n: number) =>
    `這個定時任務連續 ${n} 次沒有完成，已自動暫停，不再消耗用量。可在「定時任務」頁修改要求後恢復。`,
  supportNote: "客服傳來的訊息 · ",
  handBackNote: "你交還了瀏覽器，任務自動繼續 · ",
  handBackSummary: "你交還了瀏覽器，任務自動繼續",
  userMessage: "使用者訊息",
  quoted: (title: string) => `引用：${title}`,
  earlierTask: "先前的任務",
  supplement: {
    merged: (title: string) => `已補充到：${title}`,
    merging: (title: string) => `正在補充到：${title}`,
    cancelled: (title: string) => `已取消補充：${title}`,
    check: (title: string) => `補充需要核對：${title}`,
  },
  outgoing: {
    uploading: "附件上傳中",
    sending: "傳送中…",
    unsent: "未傳送",
    failed: "傳送失敗",
    retry: "重試",
    edit: "改一改",
  },
  needsYou: {
    label: "等你處理的任務",
    bubble: (kind: string, title: string) => `${kind}：${title}，點選檢視`,
  },
  toLatest: "回到最新訊息",
  reference: {
    label: "引用任務",
    cancel: "取消引用任務",
  },
  composer: {
    placeholder: "交給我一個任務…",
    placeholderReference: "繼續補充這個任務…",
  },
  pills: {
    pickTask: "選擇要檢視的任務",
    viewTask: "檢視這個任務",
  },
  quota: {
    near: (percent: number, at: string) => `今日免費用量已用 ${percent}%，將於 ${at} 重置。`,
    used: (at: string) => `今日免費用量已用完，將於 ${at} 恢復。`,
    ok: "知道了",
  },
};
