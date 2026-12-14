/**
 * The phone app's own abilities for the agent, given to the account signed in here. The iPhone app
 * (src/ui/tauri, DeviceTools.swift) has its Photos, Reminders and Calendar, each turned on by the console
 * (which is when iOS asks for the permission); the Android app (DeviceTools.kt) has its browser and folder,
 * turned on as a whole by handing it a link, and its calendar (Android asks then) and the photos the person picks
 * for it in the system photo picker, each turned on by the console. Either way the console hands the app a device token
 * its account just issued and says who is signed in; the app answers every message with its state. Only
 * the app's main frame on the console origin has this bridge; a browser never does.
 */
export type Ability = "photos" | "reminders" | "calendar";
export const ABILITIES: readonly Ability[] = ["photos", "reminders", "calendar"];
/** What the Android app has of them: no reminders there (Android has no system reminders). */
export const ANDROID_ABILITIES: readonly Ability[] = ["photos", "calendar"];
/** What iOS allows: "limited" is Photos with a selection of photos only; "writeOnly" is not enough to read. */
export type Permission = "authorized" | "limited" | "denied" | "writeOnly" | "notDetermined";
export type ToolsState = "off" | "connecting" | "online" | "offline" | "revoked";

export interface NativeTools {
  linked: boolean;
  linkId: string | null;
  state: ToolsState;
  /** This phone's name, offered as the link's name. */
  name: string;
  /** The app's version (iPhone). From 0.1.5 it has a browser and a folder of its own, which come with its link. */
  app?: string;
  /** On Android only photos and calendar; `shared` is how many photos the person shared there. */
  abilities: Partial<Record<Ability, { enabled: boolean; permission: Permission; shared?: number }>>;
  /** Android, answering `photosShared`: the shared photos, with small copies to recognize them by. */
  photos?: SharedPhoto[];
  /** The side-loaded Android app only (PhoneControl.kt): other apps and the screen, over its own wireless debugging. */
  control?: PhoneControl;
}

export type ControlState = "off" | "pairing" | "connecting" | "running" | "stopped";
export type ControlError =
  "code" | "pairing" | "pairing_port" | "not_paired" | "wireless_debugging" | "no_adb" | "not_shell" | "adb" | "helper";
export interface PhoneControl {
  state: ControlState;
  paired: boolean;
  error: ControlError | null;
  wirelessDebugging: boolean;
}

export interface SharedPhoto {
  id: string;
  video: boolean;
  thumb: string | null;
}

type Message =
  | { type: "status" | "unlink" | "settings" | "photosAdd" | "photosShared" }
  | { type: "photosRemove"; ids: string[] }
  | { type: "account"; account: string | null }
  | { type: "link"; token: string; linkId: string; account: string }
  | { type: "enable" | "disable"; ability: Ability }
  | { type: "control"; action: "pair" | "start" | "stop" };
/** Messages are JSON strings. iOS: a reply handler whose promise is the state, as JSON. */
type WebkitBridge = { postMessage(message: string): Promise<string> };
/** Android: a web message listener that answers with a message repeating the `seq` it was sent with. */
type AndroidBridge = {
  postMessage(message: string): void;
  addEventListener(type: "message", listener: (event: MessageEvent<string>) => void): void;
};
type ToolsWindow = Window & {
  webkit?: { messageHandlers?: { paDeviceTools?: WebkitBridge } };
  paDeviceTools?: AndroidBridge;
};
export type DeviceApp = "ios" | "android";

/** Which phone app this console runs in, if any. */
export function deviceToolsApp(): DeviceApp | null {
  const shell = window as ToolsWindow;
  if (shell.webkit?.messageHandlers?.paDeviceTools) return "ios";
  return shell.paDeviceTools ? "android" : null;
}

/** Whether a version like "0.1.5" is `min` or later. */
export function appAtLeast(version: string | undefined, min: string): boolean {
  if (!version) return false;
  const a = version.split(".").map(Number),
    b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
}

export function hasDeviceTools(app: DeviceApp): boolean {
  return deviceToolsApp() === app;
}

/** Android answers out of band, so each message carries a number its answer repeats. */
const androidWaiting = new Map<number, (reply: NativeTools & { error?: string }) => void>();
let androidSeq = 0;
let androidListening = false;

function androidAsk(app: AndroidBridge, message: Message): Promise<NativeTools> {
  if (!androidListening) {
    androidListening = true;
    app.addEventListener("message", (event) => {
      const { seq, ...reply } = JSON.parse(event.data) as NativeTools & { seq: number; error?: string };
      androidWaiting.get(seq)?.(reply);
      androidWaiting.delete(seq);
    });
  }
  return new Promise((resolve, reject) => {
    const seq = ++androidSeq;
    androidWaiting.set(seq, ({ error, ...state }) =>
      error ? reject(new Error(error)) : resolve(state as NativeTools),
    );
    app.postMessage(JSON.stringify({ ...message, seq }));
  });
}

/** One message to the app; its answer is the state after it. */
export async function askDeviceTools(message: Message): Promise<NativeTools> {
  const shell = window as ToolsWindow;
  const ios = shell.webkit?.messageHandlers?.paDeviceTools;
  if (ios) return JSON.parse(await ios.postMessage(JSON.stringify(message))) as NativeTools;
  if (shell.paDeviceTools) return androidAsk(shell.paDeviceTools, message);
  throw new Error("no device tools");
}

/** Follow the app's state as its connection changes. */
export function listenDeviceTools(callback: (state: NativeTools) => void): () => void {
  const listener = (event: Event) => callback((event as CustomEvent<NativeTools>).detail);
  window.addEventListener("pa-device-tools", listener);
  return () => window.removeEventListener("pa-device-tools", listener);
}

/**
 * Who is signed in here (null: nobody). The app connects only for the account its link belongs to,
 * pauses while nobody is signed in, and forgets the link when another account signs in.
 */
export function syncDeviceToolsAccount(account: string | null): void {
  if (deviceToolsApp()) void askDeviceTools({ type: "account", account }).catch(() => undefined);
}
