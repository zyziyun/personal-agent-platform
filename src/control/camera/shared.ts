const TOKEN_KEY = "HA_MCP_TOKEN";
const LIST_TTL_MS = 30_000;
/** A recording piece's length when the folder does not tell (cam-record writes 10 minutes). */
const PIECE_SECONDS = 600;
/** An HLS session HA handed out stays usable this long after its last request. */
const HLS_IDLE_MS = 10 * 60_000;
const MAX_FRAMES = 6;
/** The most one playlist segment may hold: a key frame interval at many times the cameras' bit rate. */
const MAX_SEGMENT_BYTES = 32 * 1024 * 1024;
/** The longest clip cut from the recording: about 110 MB at the cameras' bit rate. */
const MAX_CLIP_SECONDS = 600;
/** One ffmpeg run while cutting a clip. */
const CLIP_TIMEOUT_MS = 180_000;
const STEP = 10; // the Tapo App's single tap on a direction
const DIRECTIONS = { left: [-1, 0], right: [1, 0], up: [0, 1], down: [0, -1] } as const;
type Direction = keyof typeof DIRECTIONS;

export class CameraError extends Error {}

export interface CameraInfo {
  entity: string;
  name: string;
  state: string;
  /** HA serves it as HLS (live video in a card); otherwise the card refreshes snapshots. */
  live: boolean;
  ptz: boolean;
  recordings: boolean;
  events: boolean;
}

export interface RecordingPiece {
  file: string;
  start: number;
  end: number;
}

/** What a recording piece's index (mfra) tells: its init segment, video track and key frames. */
interface PieceIndex {
  head: Buffer;
  track: { trackId: number; timescale: number; initEnd: number };
  points: Array<{ time: number; offset: number }>;
  /** Where the fragments end (the index follows). */
  dataEnd: number;
}

export interface CameraEvent {
  file: string;
  at: number;
  label: string;
}

/** A local wall-clock time, as the cameras' file names and the people in this house write it. */
export function formatLocal(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** "2026-10-13 20:38", "2026-10-13 20:38:10", "2026-10-13T20:38:10" (local) or an ISO time with a zone. */
export function parseLocal(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (m) {
    const [y, mo, d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0)) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const t = new Date(y, mo - 1, d, h, mi, s).getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) {
    const t = Date.parse(text);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export {
  TOKEN_KEY,
  LIST_TTL_MS,
  PIECE_SECONDS,
  HLS_IDLE_MS,
  MAX_FRAMES,
  MAX_SEGMENT_BYTES,
  MAX_CLIP_SECONDS,
  CLIP_TIMEOUT_MS,
  STEP,
  DIRECTIONS,
};
export type { Direction, PieceIndex };
