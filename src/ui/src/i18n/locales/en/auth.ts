import type { auth as zh } from "../zh/auth";

export const auth: typeof zh = {
  sessionExpired: "Your session has expired. Please log in again.",
  restoring: "Restoring your session…",
  brand: "Personal Agent",
  heading: { login: "Leave it to Personal Agent", register: "Meet your Personal Agent", invite: "One invite away" },
  passwordAlternative: "or use your email and password",
  intro: {
    openRegistration:
      "You can register without an invite for now. An invite is required once 30 accounts have been active in the last 30 days.",
    login: "Log in and pick up where you left off with your AI assistant.",
    register: "Create an account and put your AI assistant to work.",
  },
  fields: {
    email: "Email",
    emailHint: "name@example.com",
    signInHint: "Email (or your old username)",
    password: "Password",
    passwordHint: "Enter your password",
    newPasswordHint: "At least 12 characters",
    confirm: "Confirm password",
    confirmHint: "Enter the password again",
    inviteCode: "Invite code",
    emailCode: "Verification code",
    emailCodeHint: "6 digits",
  },
  passwordMismatch: "The passwords don't match",
  emailCode: {
    send: "Send code",
    sending: "Sending…",
    resend: (seconds: number) => `Resend in ${seconds}s`,
    sent: (email: string) =>
      `We sent a code to ${email}. It works for 10 minutes; if it doesn't arrive, check your spam folder.`,
  },
  suspended:
    "This account has been stopped due to unusual activity. If you have questions, email feedback@personalagent.example",
  google: {
    activateOpen: "Register and continue",
    button: "Sign in / sign up with Google",
    inviteIntro: "The first time, you need an invite code. Once it's verified, you're in.",
    verified: "Google account verified",
    waiting: "Finish signing in with Google in your browser, then return to the app.",
    failed: "Google sign-in wasn't completed or has expired. Please try again.",
    activate: "Verify invite and continue",
    activating: "Verifying…",
    cancel: "Use another sign-in method",
    retry: "Try Google sign-in again",
  },
  apple: {
    button: "Sign in with Apple",
    verified: "Apple ID verified",
    failed: "Sign in with Apple didn't finish. Please try again.",
  },
  invite: {
    quotaReached: "The places for registration without an invite are full. Please enter an invite code.",
    askBefore: "Need an invite? Contact ",
    askAfter: " to request one.",
    mailSubject: "Personal Agent invite code request",
    askAdmin: "Ask your administrator for an invite code. Each code can register one account.",
  },
  sessionUnverified: "Can't verify your session right now. We'll retry once you're back online.",
  /** The console opened without reaching the server (no network, or the service is down). */
  offline: {
    title: "Can't reach Personal Agent",
    noNetwork: "This device is offline. The app opens by itself once you're back online.",
    unreachable: "The server can't be reached right now. The app opens by itself once it's back.",
    retry: "Try again",
  },
  submit: {
    register: "Sign up and log in",
    registering: "Signing up…",
    login: "Log in",
    loggingIn: "Logging in…",
  },
  switch: {
    haveAccount: "Already have an account? ",
    noAccount: "Don't have an account? ",
    toLogin: "Log in",
    toRegister: "Create an account",
  },
  foreign: {
    title: (owner: string) => `This page belongs to ${owner}`,
    body: (current: string) => `You're logged in as ${current}. A browser can be logged in to one account at a time.`,
    switchTo: (owner: string) => `Log out and log in as ${owner}`,
    backHome: "Back to my page",
  },
};
