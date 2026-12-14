import type { auth as zh } from "../zh/auth";

export const auth: typeof zh = {
  sessionExpired: "ログインの有効期限が切れました。もう一度ログインしてください。",
  restoring: "ログイン状態を復元中…",
  brand: "Personal Agent",
  heading: {
    login: "Personal Agent におまかせ",
    register: "Personal Agent をはじめよう",
    invite: "あとは招待コードだけ",
  },
  passwordAlternative: "またはメールアドレスとパスワードで",
  intro: {
    openRegistration:
      "現在は招待コードなしで新規登録できます。直近 30 日間にアクティブなアカウントが 30 に達すると招待コードが必要になります。",
    login: "ログインして、AI アシスタントとの作業を続けましょう。",
    register: "アカウントを作成して、AI アシスタントに仕事を任せましょう。",
  },
  fields: {
    email: "メールアドレス",
    emailHint: "name@example.com",
    /** Accounts from before email keep signing in with their account name. */
    signInHint: "メールアドレス（以前のアカウントはユーザー名でも可）",
    password: "パスワード",
    passwordHint: "パスワードを入力",
    newPasswordHint: "12 文字以上",
    confirm: "パスワードの確認",
    confirmHint: "もう一度パスワードを入力",
    inviteCode: "招待コード",
    emailCode: "確認コード",
    emailCodeHint: "6 桁の数字",
  },
  passwordMismatch: "パスワードが一致しません",
  emailCode: {
    send: "コードを送信",
    sending: "送信中…",
    resend: (seconds: number) => `${seconds} 秒後に再送信`,
    sent: (email: string) =>
      `${email} に確認コードを送りました。有効期限は 10 分です。届かない場合は迷惑メールフォルダもご確認ください。`,
  },
  suspended:
    "異常なアクティビティのため、このアカウントは停止されています。ご不明な点は feedback@personalagent.example までメールでお問い合わせください",
  google: {
    activateOpen: "登録して始める",
    button: "Google でログイン / 新規登録",
    inviteIntro: "初回は招待コードが必要です。確認が済むとすぐに使えます。",
    verified: "Google アカウントを確認しました",
    waiting: "ブラウザで Google へのログインを済ませてから、アプリに戻ってください。",
    failed: "Google でのログインが完了しなかったか、期限が切れました。もう一度お試しください。",
    activate: "招待コードを確認して始める",
    activating: "確認中…",
    cancel: "別の方法でログイン",
    retry: "Google でもう一度ログイン",
  },
  apple: {
    button: "Apple でサインイン",
    verified: "Apple ID を確認しました",
    failed: "Apple でのサインインが完了しませんでした。もう一度お試しください。",
  },
  invite: {
    quotaReached: "招待コードなしで登録できる枠は埋まりました。招待コードを入力してください。",
    /** Split around the mailto link. */
    askBefore: "招待コードが必要な場合は ",
    askAfter: " までお問い合わせください。",
    mailSubject: "Personal Agent 招待コードの申請",
    askAdmin: "招待コードは管理者にお問い合わせください。1 つのコードで登録できるのは 1 アカウントです。",
  },
  sessionUnverified: "現在ログイン状態を確認できません。ネットワークが回復すると自動で再試行します。",
  /** The console opened without reaching the server (no network, or the service is down). */
  offline: {
    title: "Personal Agent に接続できません",
    noNetwork: "このデバイスはオフラインです。ネットワークにつながると自動で開きます。",
    unreachable: "現在サーバーに接続できません。復旧すると自動で開きます。",
    retry: "再試行",
  },
  submit: {
    register: "登録してログイン",
    registering: "登録中…",
    login: "ログイン",
    loggingIn: "ログイン中…",
  },
  switch: {
    haveAccount: "アカウントをお持ちの方は",
    noAccount: "アカウントをお持ちでない方は",
    toLogin: "ログイン",
    toRegister: "新規登録",
  },
  foreign: {
    title: (owner: string) => `${owner} のページです`,
    body: (current: string) =>
      `現在 ${current} でログインしています。1 つのブラウザで同時にログインできるのは 1 アカウントだけです。`,
    switchTo: (owner: string) => `ログアウトして ${owner} でログイン`,
    backHome: "自分のページに戻る",
  },
};
