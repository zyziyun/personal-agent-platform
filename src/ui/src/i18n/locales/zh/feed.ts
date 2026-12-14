export const feed = {
  waiting: {
    approvals: "等你确认",
    browser: "等你操作浏览器",
    blocked: "需要补充",
    input: "等你补充",
  },
  status: {
    planning: "在办",
    needs_input: "等待你补充",
    planning_failed: "分配失败",
    waiting: "等待依赖或资源",
    queued: "排队中",
    running: "在办",
    stopping: "正在停止…",
    completed: "已完成",
    failed: "执行失败",
    interrupted: "已停止",
    unknown: "结果待核对",
    blocked: "需要补充",
  } as Record<string, string>,
  errors: {
    notUploaded: (names: string) => `${names} 没传上去`,
    retry: (message: string) => `${message}（可以再点一次）`,
    upload: (name: string, message: string) => `${name}：${message}`,
    tooManyFiles: (max: number, taken: number) => `一次最多发 ${max} 个附件，已加入前 ${taken} 个`,
    uploadFailed: "上传失败",
  },
  progress: {
    needsConfirm: "需要你确认",
    needsBrowser: "需要你操作浏览器",
    expand: (title: string) => `展开任务：${title}`,
  },
  question: {
    label: "需要你补充",
    hintForm: "填好后提交，或直接在下方输入",
    hintOptions: "点选一个，或直接在下方输入",
    hintText: "直接在下方输入回复即可",
  },
  /** Sent as the person's reply once they finished on the phone. */
  phoneDone: "我已在手机上操作完成，请继续。",
  actions: {
    quote: "引用任务",
    helpful: "有帮助",
    notHelpful: "没帮助",
    quoteLabel: (title: string) => `引用任务：${title}`,
    retryPlanning: "重试分配",
    retry: "重试",
    retryLabel: (title: string) => `重试任务：${title}`,
    stop: "停止该任务",
    details: "查看过程",
    dispatchLog: "派单日志",
    dispatchLogLabel: (title: string) => `派单日志：${title}`,
  },
  head: {
    title: "主会话",
    awaitingInput: (n: number) => `${n} 件等你补充`,
    awaitingBrowser: (n: number) => `${n} 件等你操作浏览器`,
    active: (n: number) => `${n} 件在办`,
    idle: "随时可以交给我",
    connecting: "正在连接…",
  },
  older: {
    retry: "更早的任务没加载出来，点此重试",
    loading: "正在加载更早的任务…",
  },
  /** A new account's first screen: the agent says hello and offers a few ways to begin. */
  empty: {
    title: "你好，我是 Personal Agent",
    /** The same hello, to someone whose profile says what to call them. */
    titleFor: (name: string) => `${name}，你好，我是 Personal Agent`,
    beta: "限时内测 · GPT-6.2 Sol 免费使用",
    body: "要办的事直接告诉我，我在自己的电脑上替你办好。",
    hint: "点一个试试，或直接说：",
    features: [
      {
        icon: "sharepages",
        title: "Sharepages 小程序",
        body: "一句话做出记账本、报名表，发链接就能用",
        prompt: "帮我做一个家庭记账小程序：可以记收入和支出、按月看统计，发布成链接，我和家人都能打开记账。",
      },
      {
        icon: "knowledge",
        title: "共享知识库",
        body: "和家人、团队共用，大家的 AI 都能查能记",
        prompt: "帮我建一个家庭共享知识库，记全家人的饮食偏好、过敏和常去的店，再生成一个邀请链接，我发给家人加入。",
      },
      {
        icon: "sun",
        title: "照片精修",
        body: "调光调色、压住天空，人还是原来的样子",
        prompt:
          "帮我精修一张人像照片：整体调亮、更通透，天空别过曝，皮肤稍微柔和一点，但脸和五官保持原样，不要 AI 重画。我这就把照片发给你。",
      },
    ],
    starters: [
      {
        label: "查资料做成表格",
        prompt: "上网查 4 款热门降噪耳机的价格、续航和降噪口碑，整理成一个 Excel 表格文件发给我，再推荐一款最值的。",
      },
      {
        label: "帮我盯价格",
        prompt: "去 Apple 官网查一下 iPhone 17 Pro 现在的价格告诉我，之后每天早上再查一次，降价了就提醒我。",
      },
    ],
  },
  report: {
    schedule: (rule: string) => `定时 · ${rule}`,
    support: "客服",
    noResult: "任务已结束，但没有返回文字结果，请打开详情核对。",
    writing: "正在回复",
  },
  scheduleRun: (title: string, rule: string) => `定时任务「${title}」自动运行 · ${rule} · `,
  schedulePaused: (n: number) =>
    `这个定时任务连续 ${n} 次没有完成，已自动暂停，不再消耗用量。可在「定时任务」页修改要求后恢复。`,
  supportNote: "客服发来的消息 · ",
  handBackNote: "你交还了浏览器，任务自动继续 · ",
  handBackSummary: "你交还了浏览器，任务自动继续",
  userMessage: "用户消息",
  quoted: (title: string) => `引用：${title}`,
  earlierTask: "此前任务",
  supplement: {
    merged: (title: string) => `已补充到：${title}`,
    merging: (title: string) => `正在补充到：${title}`,
    cancelled: (title: string) => `已取消补充：${title}`,
    check: (title: string) => `补充需要核对：${title}`,
  },
  outgoing: {
    uploading: "附件上传中",
    sending: "发送中…",
    unsent: "未发送",
    failed: "发送失败",
    retry: "重试",
    edit: "改一改",
  },
  needsYou: {
    label: "等你处理的任务",
    bubble: (kind: string, title: string) => `${kind}：${title}，点击查看`,
  },
  toLatest: "回到最新消息",
  reference: {
    label: "引用任务",
    cancel: "取消引用任务",
  },
  composer: {
    placeholder: "交给我一个任务…",
    placeholderReference: "继续补充这个任务…",
  },
  pills: {
    pickTask: "选择要查看的任务",
    viewTask: "查看这个任务",
  },
  /** Above the composer once a member has used 90% of the day's tokens (src/control/quota.ts). */
  quota: {
    near: (percent: number, at: string) => `今日免费用量已用 ${percent}%，将于 ${at} 重置。`,
    used: (at: string) => `今日免费用量已用完，将于 ${at} 恢复。`,
    ok: "知道了",
  },
};
