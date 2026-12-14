import type { userBrowser as zh } from "../zh/userBrowser";

export const userBrowser: typeof zh = {
  task: {
    states: {
      request: "AI Chrome での操作が必要です",
      human: "AI Chrome を操作中です",
      ai: "AI が Mac の Chrome を使用中",
      done: "Mac の AI Chrome",
    },
    group: (label: string) => `AI Chrome：${label}`,
    takeOver: "操作を引き継ぐ",
    done: "完了して続ける",
    handBack: "AI に返却",
    operate: "操作",
    view: "表示",
    showPreview: (place: string) => `${place} の画面を開く`,
    hidePreview: (place: string) => `${place} の画面を閉じる`,
    shotAlt: (place: string) => `${place} の画面`,
    openLabel: "ライブ画面を開く",
    unavailable: "現在は画面を表示できません。その Mac がオフラインか、Mac の AI Chrome が起動していません。",
    pausedHint: "AI はこのページで一時停止しています。操作が終わったら「AI に返却」をタップしてください。",
    requestHint:
      "「操作を引き継ぐ」をタップしてこのステップ（ログインなど）をここで行い、終わったら「完了して続ける」をタップしてください。ログイン状態は AI Chrome に保存されたままになります。",
    continueHint: "このページで必要な操作を終えたら AI に返却してください。返信しなくてもタスクは自動で続きます。",
    dialog: "Mac の AI Chrome",
    close: "閉じる",
    failed: "操作できませんでした",
  },
  mac: {
    address: "URL",
    placeholder: "URL を入力して Mac の AI Chrome で開く",
    open: "開く",
    opening: "開いています…",
    pages: "AI Chrome のページ",
    yours: "あなた",
    other: "その他",
    human: "あなたが操作中",
    task: (title: string) => (title ? `タスク：${title}` : "タスク"),
    close: (place: string) => `${place} を閉じる`,
    loading: "Mac の AI Chrome を読み込み中…",
    unlinked:
      "まだ Mac が接続されていません。Personal Agent の Mac アプリ を入れた Mac で、「スマートフォン」の「Mac のスマートフォンとブラウザ」からこの Mac を接続すると、AI はその Mac にある AI 専用の Chrome を使えるようになります。",
    linkMac: "Mac を接続",
    offline: "接続中の Mac がオフラインです。Mac のアプリが閉じているか、Mac がスリープしています。",
    unavailable: "Mac の AI Chrome が起動していません。その Mac に Google Chrome をインストールしてください。",
    empty:
      "開いているページはありません。AI がタスクで開いたページがここに表示されます。上に URL を入力して、AI が使うサイトに先にログインしておくこともできます。ログイン状態は保存されたままになります。",
    taskWatch: (title: string) =>
      title
        ? `タスク「${title}」のページです。表示のみ可能で、操作するには「操作を引き継ぐ」をタップしてください。`
        : "タスクのページです。表示のみ可能で、操作するには「操作を引き継ぐ」をタップしてください。",
    note: "AI 専用の Chrome です。Mac のバックグラウンドで動き、ウインドウを開かず画面も占有せず、あなた自身の Chrome には一切触れません。",
    failed: "操作できませんでした",
  },
  screen: {
    connecting: "Mac の AI Chrome に接続中…",
    reconnecting: "接続が切れました。再接続中…",
    unavailable: "AI Chrome は現在利用できません",
    watchHint: "表示のみ：ピンチで拡大縮小、ドラッグで移動できます。「操作を引き継ぐ」をタップすると操作できます。",
    actHint:
      "タップ＝クリック · ドラッグ＝スクロール · 長押ししてドラッグ＝ドラッグ操作 · ピンチで拡大縮小 · ダブルタップで拡大",
    typingHint: "キーボード入力はそのままページに送られます",
    keyboardLabel: "キーボードでページに入力",
    page: "ページの画面",
    toolbar: "ページ操作",
    back: "戻る",
    forward: "進む",
    reload: "再読み込み",
    enter: "Enter",
    backspace: "Backspace",
    tab: "Tab",
    escape: "Esc",
    textPlaceholder: "テキストを入力してページの入力欄に送信",
    textLabel: "ページに送るテキスト",
    send: "送信",
  },
};
