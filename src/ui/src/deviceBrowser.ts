import { isWebLink } from "./sandboxLink";

type BrowserBridge = { postMessage(url: string): void };
type BrowserWindow = Window & {
  paDeviceBrowser?: BrowserBridge;
  webkit?: { messageHandlers?: { paDeviceBrowser?: BrowserBridge } };
};

function nativeBridge(): BrowserBridge | undefined {
  const native = window as BrowserWindow;
  return native.paDeviceBrowser ?? native.webkit?.messageHandlers?.paDeviceBrowser;
}

export function hasNativeBrowser(): boolean {
  return Boolean(nativeBridge());
}

/** Install the listener before notifying Android, which may hold a cold-start callback. */
export function listenGoogleReturn(callback: (detail: { ticket?: string; error?: string }) => void): () => void {
  const listener = (event: Event) => callback((event as CustomEvent<{ ticket?: string; error?: string }>).detail ?? {});
  window.addEventListener("pa-google-return", listener);
  nativeBridge()?.postMessage("personalagent-auth-ready");
  return () => window.removeEventListener("pa-google-return", listener);
}

type AppleBridge = { postMessage(nonce: string): void };
const appleBridge = () =>
  (window as Window & { webkit?: { messageHandlers?: { paAppleSignIn?: AppleBridge } } }).webkit?.messageHandlers
    ?.paAppleSignIn;

/** The iOS app's system Sign in with Apple (a shell from before it has none). */
export function hasAppleSignIn(): boolean {
  return Boolean(appleBridge());
}

/** Asks the system to sign in with Apple, with the server's nonce; `error` is "canceled" when the person backed out. */
export function signInWithApple(nonce: string): Promise<{ identityToken?: string; error?: string }> {
  return new Promise((resolve) => {
    const listener = (event: Event) => {
      window.removeEventListener("pa-apple-return", listener);
      resolve((event as CustomEvent<{ identityToken?: string; error?: string }>).detail ?? { error: "failed" });
    };
    window.addEventListener("pa-apple-return", listener);
    const bridge = appleBridge();
    if (bridge) bridge.postMessage(nonce);
    else {
      window.removeEventListener("pa-apple-return", listener);
      resolve({ error: "failed" });
    }
  });
}

/** Opens synchronously in the click/tap gesture, so browsers allow the new tab. */
export function openDeviceBrowser(url: string): void {
  if (!isWebLink(url)) return;
  const bridge = nativeBridge();
  if (bridge) bridge.postMessage(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

/** Let web anchors keep their native modifier-click and popup semantics. */
export function openNativeBrowser(url: string): boolean {
  const bridge = nativeBridge();
  if (!bridge || !isWebLink(url)) return false;
  bridge.postMessage(url);
  return true;
}
