import path from "node:path";
import type { Config } from "../config.js";
import { expandHome, readSecretFile } from "../../common/secrets.js";
import type { AppContext } from "../context.js";
import { DIRECTIONS, MAX_CLIP_SECONDS, MAX_FRAMES, TOKEN_KEY } from "./shared.js";

const CARD_HINT =
  "To let the user watch, write a camera card in your reply: a fenced block ```camera holding " +
  '{"camera": "<entity>"} for live video, or {"camera": "<entity>", "at": "YYYY-MM-DD HH:MM:SS"} to play the recording from that moment.';

export const CAMERA_TOOLS = [
  {
    name: "camera_list",
    description:
      "List the home's cameras with what each can do: live video, pan/tilt, continuous recording (and how far back it goes), event clips. " +
      CARD_HINT,
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "camera_snapshot",
    description:
      "Look at what a camera sees right now: returns the current picture. Use it to answer questions about the scene; to let the user watch, give them a camera card instead.",
    inputSchema: {
      type: "object",
      properties: {
        camera: { type: "string", description: "The camera entity, e.g. camera.c201_go2rtc (from camera_list)" },
      },
      required: ["camera"],
    },
  },
  {
    name: "camera_ptz",
    description:
      "Turn a pan/tilt camera: a direction (each step is one tap of the official app's arrow, a small turn) or a preset saved in the camera's app. " +
      "Returns the picture after it moved, so you can check where it points and turn again if needed.",
    inputSchema: {
      type: "object",
      properties: {
        camera: { type: "string", description: "The camera entity" },
        direction: { type: "string", enum: Object.keys(DIRECTIONS), description: "Which way to turn" },
        steps: { type: "integer", minimum: 1, maximum: 5, description: "How many taps, default 1" },
        preset: {
          type: "string",
          description: "Instead of a direction: the name of a preset position saved in the camera's app",
        },
      },
      required: ["camera"],
    },
  },
  {
    name: "camera_recordings",
    description:
      "What a camera recorded: the span the continuous recording covers (and any gaps), and the event clips (person or motion detections) in a time range. " +
      "Times are local, YYYY-MM-DD HH:MM:SS. Use it to find when something happened, then look with camera_recording_frames or give the user a camera card at that time.",
    inputSchema: {
      type: "object",
      properties: {
        camera: { type: "string", description: "The camera entity" },
        from: { type: "string", description: "Start of the range, local time; default 24 hours ago" },
        to: { type: "string", description: "End of the range, local time; default now" },
        label: {
          type: "string",
          description: "Only events whose label contains this, e.g. 人形 (person) or 移动 (motion)", // i18n-exempt: the labels the cameras report
        },
      },
      required: ["camera"],
    },
  },
  {
    name: "camera_recording_frames",
    description:
      "Look at the continuous recording: returns pictures from the given local time, one every interval_seconds (up to 6), each labeled with its time. " +
      "Use it to see what happened at a past moment, e.g. around an event from camera_recordings.",
    inputSchema: {
      type: "object",
      properties: {
        camera: { type: "string", description: "The camera entity" },
        at: { type: "string", description: "Local time of the first picture, YYYY-MM-DD HH:MM:SS" },
        count: { type: "integer", minimum: 1, maximum: MAX_FRAMES, description: "How many pictures, default 1" },
        interval_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 600,
          description: "Seconds between pictures, default 10",
        },
      },
      required: ["camera", "at"],
    },
  },
  {
    name: "camera_recording_clip",
    description:
      "Cut a video clip, with its sound, out of the continuous recording and save it as an MP4 in the user's workspace: from and to are local times, YYYY-MM-DD HH:MM:SS, at most " +
      MAX_CLIP_SECONDS / 60 +
      " minutes apart. " +
      "The clip is copied from the recording without re-encoding, so it starts at the key frame just before from (it reports the exact times). " +
      "This is how to export, download, send or edit a recording: never open the console's playback page in the browser for it. Put the returned path in your reply as a link on a line of its own, which the console shows as a player.",
    inputSchema: {
      type: "object",
      properties: {
        camera: { type: "string", description: "The camera entity" },
        from: { type: "string", description: "Start, local time YYYY-MM-DD HH:MM:SS" },
        to: { type: "string", description: "End, local time YYYY-MM-DD HH:MM:SS" },
        path: {
          type: "string",
          description:
            "Where to save it: an absolute .mp4 path in the workspace, e.g. in this task's folder; default a new file under camera/",
        },
      },
      required: ["camera", "from", "to"],
    },
  },
];

export const CAMERA_TOOL_NAMES = new Set(CAMERA_TOOLS.map((t) => t.name));

/** Saving a clip in one account's workspace. */
export interface ClipFiles {
  write(path: string, bytes: Buffer): Promise<void>;
}

/** An account's workspace, reached through its own sandbox. */
export function sandboxClipFiles(ctx: Pick<AppContext, "container">): ClipFiles {
  return {
    async write(file, bytes) {
      const mkdir = await ctx.container.execInSandbox(["mkdir", "-p", "--", path.posix.dirname(file)], {
        timeoutMs: 30_000,
      });
      if (mkdir.code !== 0) throw new Error(`Failed to create the folder: ${mkdir.stderr.trim().slice(0, 200)}`);
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(bytes)]), path.posix.basename(file));
      form.append("path", file);
      const res = await ctx.container.fetch("/v1/file/upload", {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(300_000),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; message?: string };
      if (!res.ok || json.success === false) throw new Error(`Failed to save the clip: ${json.message ?? res.status}`);
    },
  };
}

export const CAMERA_POLICY =
  "Cameras are on pa_ha too: when the user wants to see a camera, check on a room, turn a camera, or find out what happened earlier, use camera_list, camera_snapshot, camera_ptz, camera_recordings, camera_recording_frames and camera_recording_clip. " +
  'To let the user watch, put a camera card in your reply (a fenced ```camera block with {"camera": "<entity>"} for live video, adding "at": "YYYY-MM-DD HH:MM:SS" to play the recording from that moment) rather than only describing it. ' +
  "When asked what happened, find the events with camera_recordings, look at the frames before answering, say what you actually saw with times, and add a card at the moment so the user can watch it. " +
  "When the user wants a recording exported, downloaded, sent or edited, cut it with camera_recording_clip and link the saved file; the console's playback page is not for the browser, and never ask the user to sign in to the console. " +
  "Turn a camera only when the user asks, and say where it points afterwards; do not switch camera detection or privacy settings unless asked.";

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
};
type WsMessage = Record<string, unknown> & { type: string };

/** HA's address from PA_HA_MCP_URL and its token from HA_MCP_TOKEN (read on first use); null without a usable URL. */
export function haAccess(cfg: Config): { baseUrl: string; token: () => string | null } | null {
  if (!cfg.haMcp.backendUrl) return null;
  let origin: string;
  try {
    origin = new URL(cfg.haMcp.backendUrl).origin;
  } catch {
    return null;
  }
  let token: string | null | undefined;
  const read = () => {
    if (token !== undefined) return token;
    const fromEnv = process.env[TOKEN_KEY]?.trim();
    if (fromEnv) return (token = fromEnv);
    const file = readSecretFile(expandHome(cfg.haMcp.secretsFile), TOKEN_KEY);
    return (token = file.ok ? file.value : null);
  };
  return { baseUrl: origin, token: read };
}

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] };
}

function image(shot: { bytes: Buffer; contentType: string }, caption: string): ToolResult {
  return {
    content: [
      { type: "text", text: caption },
      {
        type: "image",
        data: shot.bytes.toString("base64"),
        mimeType: shot.contentType.split(";")[0]!.trim() || "image/jpeg",
      },
    ],
  };
}

export { CARD_HINT, text, image };
export type { ToolResult, WsMessage };
