import type { agent as zh } from "../zh/agent.js";
export const agent: typeof zh = {
  conversation: {
    titleEmpty: "タイトルを入力してください",
    titleTooLong: (max: number) => `タイトルは ${max} 文字までです`,
    missing: "会話が見つかりません",
    archived: "会話はアーカイブされているため、メッセージを送信できません",
  },
  turn: {
    serviceUnavailable: "サービスを一時的に利用できません。しばらくしてから再試行してください",
    duplicateMessageId: "このメッセージ ID は内容の異なる別のメッセージに使われているため、重複した送信を拒否しました",
    textOnlyModel: "このモデルはテキストの入力にのみ対応しています。画像の添付ファイルを外してから再試行してください",
    restartedWhileRunning:
      "サービスの再起動時にこのターンが実行中だったため、実行結果は不明です。サンドボックスで操作が行われた可能性があります",
    restartedWhileRunningNotice:
      "サービスの再起動時にこのターンが実行中だったため、実行結果は不明です。サンドボックスで操作（ファイル・プロセス・ブラウザの状態）が行われた可能性があります。タスクは新しいターンで自動的に続き、まずどの操作が反映済みかを確認します。それ以外の場合は、サンドボックスの状態を確認してから送信し直してください。",
    restartedWhileQueued: "サービスの再起動により、待機中のターンが取り消されました",
    restartedWhileQueuedNotice:
      "サービスの再起動により、このターンは始まる前に取り消されました。安心して送信し直せます。",
    startConnectionLost: "ターンの開始時にサンドボックスの Codex との接続が途切れたため、実行結果は不明です",
    connectionLost: "サンドボックスの Codex との接続が途切れました",
    connectionLostBecause: (reason: string) => `サンドボックスの Codex との接続が途切れました：${reason}`,
    outcomeUnknown: (cause: string) => `${cause}。今回の実行結果は不明です`,
    outcomeUnknownNotice: (cause: string) =>
      `${cause}。今回の実行結果は不明で、操作が行われた可能性があります。タスクは新しいターンで自動的に続き、まずどの操作が反映済みかを確認します。それ以外の場合は、サンドボックス内のファイルやプロセスの状態を確認してから送信し直してください。`,
    checkSandbox: (message: string) =>
      `${message}。先にサンドボックス内のファイルとプロセスの状態を確認してください。このターンは自動では再実行しません。`,
    maintenance: "サービスはメンテナンス中です。しばらくしてからもう一度お試しください",
    failed: (reason: string) => `実行に失敗しました：${reason}`,
    codexEnded: (status: string) => `Codex のターンの終了状態：${status}`,
    stopTimedOut: (minutes: number) => `停止を要求してから ${minutes} 分たっても終了していません`,
    crossHarnessFork: "Codex と Claude Code の会話は互いに fork できません",
  },
  stop: {
    queuedCancelled: "ユーザーが待機中のターンを取り消しました",
    queued: "待機中のターンを取り消しました",
    none: "実行中または待機中のターンはありません",
    notDelivered: "停止の要求がまだサンドボックスに届いていません。2 分以内に終わらない場合は結果の確認待ちにします",
    requested: "現在の実行の停止を要求しました",
    starting: "停止を要求しました。このターンは開始しだいすぐに中断します",
  },
  approval: {
    missing: "承認リクエストが見つかりません",
    handled: "この承認は処理済みです",
    unsupported: (method: string) => `サポートされていない承認の種類です：${method}`,
    expired: "この承認は無効になりました",
    done: "処理しました",
  },
  claude: {
    disabled: "Claude Code の実行エンジンが有効になっていません",
    busy: "この会話にはすでに実行中のターンがあります",
    failed: "Claude Code の実行に失敗しました",
    steerNotDelivered: "ターンが終了したため、補足は届きませんでした",
    outputTruncated: "…（出力が長すぎるため省略しました）",
    image: "[画像]",
  },
  dispatch: {
    failed: (error: string) => `タスクの振り分けに失敗しました：${error}`,
    timedOut: (seconds: number) =>
      `振り分けがタイムアウトしました：振り分けエージェントが ${seconds} 秒以内に結果を返しませんでした。「再試行」を押してください`,
  },
  hostCodex: {
    off: "このデプロイではホストの Codex ログインが有効になっていません（PA_HOST_CODEX=off）",
    unavailable: (message: string) => `ホストの Codex の認証を利用できません：${message}`,
  },
  models: {
    claudeName: (name: string) => `${name}（Claude Code）`,
    claudeOpus: "Claude Code の実行エンジン。おすすめの既定です。",
    claudeSonnet: "Claude Code の実行エンジン。より高速です。",
    claudeFable: "Claude Code の実行エンジン。最も高性能で、価格も最も高くなります。",
    bridgeChatgpt:
      "メンバー用モデルゲートウェイ経由でオーナーの ChatGPT ログインを使います。認証情報はホスト側でのみ付加されます。",
    bridgeTextOnly: "メンバー用モデルゲートウェイが提供するモデルです。テキストの入力にのみ対応しています。",
  },
  jev: {
    notConfigured: "Jev が設定されていません",
    httpStatus: (status: number) => `Jev が HTTP ${status} を返しました`,
    incomplete: (question: string) => `${question} に対する Jev の回答が不完全です`,
  },
  soul: {
    invalid: "SOUL.md は有効なテキストで、64 KB 以下にしてください。",
    notLoaded: "保存する前に SOUL.md を読み込んでください。",
    conflict: "SOUL.md が別のページで変更されました。読み込み直してから、あなたの変更をまとめてください。",
  },
};
