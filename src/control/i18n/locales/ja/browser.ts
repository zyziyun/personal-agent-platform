import type { browser as zh } from "../zh/browser.js";
export const browser: typeof zh = {
  lifecycle: {
    closed: "ブラウザのライフサイクル管理は終了しています",
    errors: {
      disabled: "ブラウザのライフサイクル管理が有効になっていません",
      holders: "使用中（タスク・閲覧・保持）のため、ブラウザを解放しませんでした",
      shutdown: "ライフサイクル管理が終了したため、ブラウザの解放を取りやめました",
      snapshot_failed: "ブラウザのスナップショットに失敗したため、ブラウザを動かしたままにしました",
      snapshot_blocked: "ページの状態を安全に保存できないため、ブラウザの解放を取りやめました",
      snapshot_incomplete: "スナップショットがすべてのタブを含んでいないため、ブラウザの解放を取りやめました",
      snapshot_storage_missing:
        "スナップショットに Cookie・ローカルストレージ・IndexedDB がないため、ログイン状態を失わないようブラウザの解放を取りやめました",
      reconcile_failed: "ブラウザの実際の状態を確認できないため、ブラウザの使用を止めました",
      restore_pending: "実行中のブラウザにまだ復元していないスナップショットがあるため、今はブラウザを解放しません",
      transition_busy:
        "別のプロセスがブラウザを停止または復元しているため、今は解放しません。しばらくして自動的に再試行します",
      stop_failed: "ブラウザを停止できませんでした。実際の状態を確認しています",
      stop_unattributed: "実行中のブラウザの所属を確認できないため、ブラウザの解放を取りやめました",
      wake_failed: "ブラウザを復元できませんでした。スナップショットはそのまま残っています",
      runtime_error: "ブラウザのライフサイクル管理で実行時エラーが起きました",
    },
    blocked: {
      ambiguous_duplicate_tabs:
        "同じ URL のタブを区別できないため、ブラウザを残しました。しばらくして自動的に再試行します",
      tab_identity_unverified:
        "タブを確認している間にページが変わったか接続に失敗したため、ブラウザを残しました。しばらくして自動的に再試行します",
      tab_focus_unverified:
        "元々選択されていたタブを確認できないため、ブラウザを残しました。しばらくして自動的に再試行します",
      tab_set_mismatch:
        "ブラウザとツールのタブ一覧が一致しないため、ブラウザを残しました。しばらくして自動的に再試行します",
      tab_target_not_unique: "タブを一意に特定できないため、ブラウザを残しました",
      cdp_target_missing_id: "タブに実行時の ID がないため、ブラウザを残しました",
      dirty_input: "ページに未送信の入力があるため、ブラウザを残しました。入力を送信するか消すと自動的に解放できます",
      download_in_flight:
        "未完了のダウンロードがあるため、ブラウザを残しました。ダウンロードが終わると自動的に解放できます",
      unsupported_scheme: "まだ復元に対応していない種類のページがあるため、ブラウザを残しました",
      tab_error: "ページの状態を読み取れなかったため、ブラウザを残しました。しばらくして自動的に再試行します",
      storage_unavailable: "サイトのストレージを保存できなかったため、ログイン状態を守るためにブラウザを残しました",
    },
  },
  runtime: {
    toolDirOwnership:
      "ブラウザのツールフォルダは root が管理し、サンドボックスのユーザーが置き換えられないようにしてください",
    toolDirUnreachable: (code: number, detail: string) =>
      `ブラウザのツールフォルダを確認できません。サンドボックスが動いていないか、接続できない可能性があります（exit ${code}）：${detail}`,
    toolDirCreate: (detail: string) => `ブラウザのツールフォルダを作成できません：${detail}`,
    scriptChmod: (detail: string) => `ブラウザのツールスクリプトの権限を設定できません：${detail}`,
    storageChmod: (detail: string) => `ブラウザのストレージスクリプトの権限を設定できません：${detail}`,
    storageInstall: (detail: string) => `ブラウザのストレージの依存関係をインストールできません：${detail}`,
  },
  tabs: {
    installFailed: (detail: string) => `ブラウザのタブサービスをインストールできません：${detail}`,
    startFailed: (detail: string) => `ブラウザのタブサービスを起動できません：${detail}`,
    startTimeout: "ブラウザのタブサービスが起動後、時間内に準備できませんでした",
    noTab: "このタブは閉じられたか、このタスクのものではありません",
    pageClosed: "このタブは閉じられています",
    inputUnavailable: "ブラウザへの入力を一時的に利用できません。しばらくしてから再試行してください",
    unavailable: "ブラウザを一時的に利用できません。しばらくしてから再試行してください",
    noRequest: "このページはログイン待ちではありません",
    loginBusy: "パスワードがこのページにログイン情報を入力しています。少々お待ちください",
    siteChanged: "ページはもうこのサイトではありません",
    siteChangedNotFilled: "ページはもうこのサイトではないため、入力しませんでした",
    notHeld: (task: string) => `このページはタスク「${task}」が操作中です。先に「操作を引き継ぐ」を押してください`,
    noHeldTab: "先にタスクのカードで操作したいページの「操作を引き継ぐ」を押してから、ここで入力してください",
    tooLong: "一度に入力できるのは 2000 文字までです",
    memoryTight:
      "サンドボックスのメモリが不足しているため、今は新しいタブを開きません。ブラウザのタブ一覧で不要になったページを閉じてから、もう一度お試しください。",
    pageInUse: "タスクがこのページを使用中のため、今は閉じられません",
    windowMissing: "新しく開いたウィンドウが見つかりません",
    loginNotPassword: (step: number, label: string, type: string) =>
      `手順 ${step}（${label}）がパスワード欄ではありません（type=${type}）。パスワードはパスワード欄にだけ入力します`,
    loginStepFailed: (step: number, label: string, detail: string) =>
      `手順 ${step}（${label}）に失敗しました：${detail}`,
    openedPage: "あなたが開いたページ",
    reopenedPage: "開き直したページ",
    needsYou: "ブラウザでの操作が必要です",
    signIn: (site: string) => `${site} へのログインが必要です`,
  },
};
