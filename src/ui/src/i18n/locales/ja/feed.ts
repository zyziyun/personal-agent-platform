import type { feed as zh } from "../zh/feed";
export const feed: typeof zh = {
  waiting: {
    approvals: "確認待ち",
    browser: "ブラウザ操作待ち",
    blocked: "補足が必要",
    input: "入力待ち",
  },
  status: {
    planning: "対応中",
    needs_input: "入力待ち",
    planning_failed: "振り分け失敗",
    waiting: "依存タスク・リソース待ち",
    queued: "待機中",
    running: "対応中",
    stopping: "停止しています…",
    completed: "完了",
    failed: "失敗",
    interrupted: "停止済み",
    unknown: "結果の確認待ち",
    blocked: "補足が必要",
  } as Record<string, string>,
  errors: {
    notUploaded: (names: string) => `${names} をアップロードできませんでした`,
    retry: (message: string) => `${message}（もう一度お試しください）`,
    upload: (name: string, message: string) => `${name}：${message}`,
    tooManyFiles: (max: number, taken: number) =>
      `一度に送れる添付ファイルは ${max} 件までです。最初の ${taken} 件を追加しました`,
    uploadFailed: "アップロードに失敗しました",
  },
  progress: {
    needsConfirm: "確認が必要です",
    needsBrowser: "ブラウザの操作が必要です",
    expand: (title: string) => `タスクを展開：${title}`,
  },
  question: {
    label: "補足をお願いします",
    hintForm: "入力して送信するか、下の欄に直接入力してください",
    hintOptions: "いずれかを選ぶか、下の欄に直接入力してください",
    hintText: "下の欄に返信を入力してください",
  },
  /** Sent as the person's reply once they finished on the phone. */
  phoneDone: "スマートフォンでの操作が終わりました。続けてください。",
  actions: {
    quote: "タスクを引用",
    helpful: "役に立った",
    notHelpful: "役に立たなかった",
    quoteLabel: (title: string) => `タスクを引用：${title}`,
    retryPlanning: "振り分けを再試行",
    retry: "再試行",
    retryLabel: (title: string) => `タスクを再試行：${title}`,
    stop: "このタスクを停止",
    details: "経過を見る",
    dispatchLog: "振り分けログ",
    dispatchLogLabel: (title: string) => `振り分けログ：${title}`,
  },
  head: {
    title: "メインチャット",
    awaitingInput: (n: number) => `入力待ち ${n} 件`,
    awaitingBrowser: (n: number) => `ブラウザ操作待ち ${n} 件`,
    active: (n: number) => `対応中 ${n} 件`,
    idle: "いつでもお任せください",
    connecting: "接続しています…",
  },
  older: {
    retry: "以前のタスクを読み込めませんでした。タップして再試行",
    loading: "以前のタスクを読み込んでいます…",
  },
  /** A new account's first screen: the agent says hello and offers a few ways to begin. */
  empty: {
    title: "こんにちは、Personal Agent です",
    titleFor: (name: string) => `${name}さん、こんにちは。Personal Agent です`,
    beta: "期間限定ベータ · GPT-6.2 Sol 無料で利用可能",
    body: "やりたいことを伝えてください。わたし専用のパソコンで代わりに片づけます。",
    hint: "タップして試すか、そのまま話しかけてください：",
    features: [
      {
        icon: "sharepages",
        title: "Sharepages ミニアプリ",
        body: "家計簿や申込フォームをひと言で作成、リンクを送ればすぐ使えます",
        prompt:
          "家族で使える家計簿ミニアプリを作って。収入と支出を記録でき、月ごとの集計が見られて、リンクで公開すれば家族みんなで開いて記録できるようにしてください。",
      },
      {
        icon: "knowledge",
        title: "共有ナレッジベース",
        body: "家族やチームで共有。みんなの AI が調べて記録できます",
        prompt:
          "家族の共有ナレッジベースを作って。家族全員の食の好み、アレルギー、よく行くお店を記録して、家族に送れる招待リンクも作ってください。",
      },
      {
        icon: "sun",
        title: "写真のレタッチ",
        body: "明るさ・色・空を整えて、顔は撮ったまま",
        prompt:
          "人物写真をレタッチしてください：全体を明るく透明感のある仕上がりに、空は白飛びさせず、肌は少しなめらかに。ただし顔や表情は撮ったままで、AI で描き直さないでください。このあと写真を送ります。",
      },
    ],
    starters: [
      {
        label: "調べて表にまとめる",
        prompt:
          "人気のノイズキャンセリングイヤホン 4 機種について、価格、バッテリー持ち、ノイズキャンセリングの評判をネットで調べて Excel ファイルにまとめて送って。いちばんお得な 1 台もおすすめしてください。",
      },
      {
        label: "価格を見張る",
        prompt:
          "Apple の公式サイトで iPhone 17 Pro の現在の価格を調べて教えて。その後も毎朝チェックして、値下がりしたら知らせてください。",
      },
    ],
  },
  report: {
    schedule: (rule: string) => `定期 · ${rule}`,
    support: "サポート",
    noResult: "タスクは終了しましたが、テキストの結果が返されませんでした。詳細を開いて確認してください。",
    writing: "返信中",
  },
  scheduleRun: (title: string, rule: string) => `定期タスク「${title}」の自動実行 · ${rule} · `,
  schedulePaused: (n: number) =>
    `この定期タスクは ${n} 回続けて完了しなかったため、自動で一時停止しました。これ以上の利用量はかかりません。「定期タスク」ページで依頼内容を直してから再開できます。`,
  supportNote: "サポートからのメッセージ · ",
  handBackNote: "ブラウザを返却したので、タスクを自動で再開します · ",
  handBackSummary: "ブラウザを返却したので、タスクを自動で再開します",
  userMessage: "ユーザーのメッセージ",
  quoted: (title: string) => `引用：${title}`,
  earlierTask: "以前のタスク",
  supplement: {
    merged: (title: string) => `補足しました：${title}`,
    merging: (title: string) => `補足しています：${title}`,
    cancelled: (title: string) => `補足を取り消しました：${title}`,
    check: (title: string) => `補足の確認が必要です：${title}`,
  },
  outgoing: {
    uploading: "添付ファイルをアップロード中",
    sending: "送信中…",
    unsent: "未送信",
    failed: "送信に失敗しました",
    retry: "再試行",
    edit: "編集",
  },
  needsYou: {
    label: "対応待ちのタスク",
    bubble: (kind: string, title: string) => `${kind}：${title}（タップして表示）`,
  },
  toLatest: "最新のメッセージへ",
  reference: {
    label: "タスクを引用",
    cancel: "タスクの引用を取り消す",
  },
  composer: {
    placeholder: "タスクを任せてください…",
    placeholderReference: "このタスクに補足する…",
  },
  pills: {
    pickTask: "表示するタスクを選択",
    viewTask: "このタスクを表示",
  },
  quota: {
    near: (percent: number, at: string) => `本日の無料利用枠の ${percent}% を使いました。${at} にリセットされます。`,
    used: (at: string) => `本日の無料利用枠を使い切りました。${at} に再開します。`,
    ok: "OK",
  },
};
