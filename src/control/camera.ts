import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type http from "node:http";
import type { Config, HaCameraSpec } from "./config.js";
import type { Logger } from "../common/logger.js";
import { requireWorkspaceFilePath } from "./documents/paths.js";
import { eventsOf, PIECE, piecesOf } from "./camera/recordings.js";
import { rebaseFragments, segmentOf, playlistOf, syncPointsOf, videoTrackOf } from "./camera/mp4.js";
import {
  CameraError,
  CLIP_TIMEOUT_MS,
  DIRECTIONS,
  formatLocal,
  parseLocal,
  HLS_IDLE_MS,
  LIST_TTL_MS,
  MAX_CLIP_SECONDS,
  MAX_SEGMENT_BYTES,
  STEP,
  type CameraEvent,
  type CameraInfo,
  type Direction,
  type PieceIndex,
  type RecordingPiece,
} from "./camera/shared.js";
import { haAccess, text, type ClipFiles, type ToolResult, type WsMessage } from "./camera/tools.js";
import { toolHandlers } from "./camera/toolHandlers.js";

/**
 * Home Assistant cameras beyond what Assist offers: a look at the picture now,
 * pan/tilt, the continuous recording and its event clips, and live video for
 * camera cards in messages. Everything goes through HA with the same long-lived
 * token as the MCP gateway (HA_MCP_TOKEN), which stays in the control plane:
 * executors get the tools on `pa_ha`, the console gets same-origin proxies
 * (live HLS, recording pieces, frames), and nothing reaches HA from a sandbox
 * or a browser directly. Recordings and pan/tilt are per camera (PA_HA_CAMERAS).
 */

export {
  CameraError,
  formatLocal,
  parseLocal,
  type CameraEvent,
  type CameraInfo,
  type RecordingPiece,
} from "./camera/shared.js";
export { eventsOf, piecesOf } from "./camera/recordings.js";
export { playlistOf, rebaseFragments, segmentOf, syncPointsOf, videoTrackOf } from "./camera/mp4.js";
export {
  CAMERA_POLICY,
  CAMERA_TOOLS,
  CAMERA_TOOL_NAMES,
  haAccess,
  sandboxClipFiles,
  type ClipFiles,
} from "./camera/tools.js";

export class HaCameras {
  #base: string;
  #token: () => string | null;
  #cameras: Record<string, HaCameraSpec>;
  #log: Logger;
  #ffmpeg: string;
  #lists = new Map<string, { at: number; files: Promise<string[]> }>();
  #indexes = new Map<string, PieceIndex>();
  /** HLS sessions this process handed out: token -> last use. */
  #hls = new Map<string, number>();

  constructor(opts: {
    baseUrl: string;
    token: () => string | null;
    cameras: Record<string, HaCameraSpec>;
    log: Logger;
    ffmpeg?: string;
  }) {
    this.#base = opts.baseUrl.replace(/\/+$/, "");
    this.#token = opts.token;
    this.#cameras = opts.cameras;
    this.#log = opts.log.child("camera");
    this.#ffmpeg = opts.ffmpeg ?? "ffmpeg";
  }

  /** The deployment's cameras (haAccess); null without HA. */
  static from(cfg: Config, log: Logger): HaCameras | null {
    const access = haAccess(cfg);
    return access ? new HaCameras({ ...access, cameras: cfg.haMcp.cameras, log }) : null;
  }

  #auth(): string {
    const token = this.#token();
    if (!token) throw new CameraError("Home Assistant is not configured");
    return `Bearer ${token}`;
  }

  async #rest(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.#base}${path}`, {
        ...init,
        headers: { authorization: this.#auth(), ...init.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof CameraError) throw err;
      throw new CameraError(`Cannot reach Home Assistant (${err instanceof Error ? err.message : String(err)})`);
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      this.#log.warn("Home Assistant rejected the camera token");
      throw new CameraError("Home Assistant refused the request");
    }
    return res;
  }

  /** One command over HA's WebSocket API (camera streams and the media browser live only there). */
  async #ws<T>(message: WsMessage, timeoutMs = 20_000): Promise<T> {
    const token = this.#auth().slice("Bearer ".length);
    return await new Promise<T>((resolve, reject) => {
      const ws = new WebSocket(`${this.#base.replace(/^http/, "ws")}/api/websocket`);
      const done = (fn: () => void) => {
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* already closed */
        }
        fn();
      };
      const timer = setTimeout(
        () => done(() => reject(new CameraError("Home Assistant did not answer in time"))),
        timeoutMs,
      );
      ws.onerror = () => done(() => reject(new CameraError("Cannot reach Home Assistant")));
      ws.onmessage = (ev) => {
        let m: { type?: string; success?: boolean; result?: unknown; error?: { code?: string; message?: string } };
        try {
          m = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (m.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: token }));
        else if (m.type === "auth_invalid") done(() => reject(new CameraError("Home Assistant refused the request")));
        else if (m.type === "auth_ok") ws.send(JSON.stringify({ id: 1, ...message }));
        else if (m.type === "result")
          done(() =>
            m.success
              ? resolve(m.result as T)
              : reject(new CameraError(m.error?.message ?? "Home Assistant refused the request")),
          );
      };
    });
  }

  async #states(): Promise<Array<{ entity_id: string; state: string; attributes: Record<string, unknown> }>> {
    const res = await this.#rest("/api/states");
    if (!res.ok) throw new CameraError(`Home Assistant answered ${res.status}`);
    return (await res.json()) as Array<{ entity_id: string; state: string; attributes: Record<string, unknown> }>;
  }

  /** Whether the account may see this camera at all (its spec's accounts, if any). */
  visible(entity: string, username: string): boolean {
    const accounts = this.#cameras[entity]?.accounts;
    return !accounts || accounts.includes(username);
  }

  async list(username: string): Promise<CameraInfo[]> {
    const cameras = (await this.#states()).filter(
      (s) => s.entity_id.startsWith("camera.") && this.visible(s.entity_id, username),
    );
    return await Promise.all(cameras.map((s) => this.#info(s)));
  }

  /** One camera; a name that is not a camera in HA, or not one for this account, is refused alike. */
  async camera(entity: unknown, username: string): Promise<CameraInfo> {
    if (typeof entity !== "string" || !/^camera\.[a-z0-9_]+$/.test(entity))
      throw new CameraError("camera must be a camera entity such as camera.c201_go2rtc (see camera_list)");
    if (!this.visible(entity, username)) throw new CameraError(`There is no camera ${entity}; see camera_list`);
    const res = await this.#rest(`/api/states/${entity}`);
    if (res.status === 404) throw new CameraError(`There is no camera ${entity}; see camera_list`);
    if (!res.ok) throw new CameraError(`Home Assistant answered ${res.status}`);
    return await this.#info(
      (await res.json()) as { entity_id: string; state: string; attributes: Record<string, unknown> },
    );
  }

  async #info(s: { entity_id: string; state: string; attributes: Record<string, unknown> }): Promise<CameraInfo> {
    const spec = this.#cameras[s.entity_id] ?? {};
    const types = await this.#ws<{ frontend_stream_types?: string[] }>({
      type: "camera/capabilities",
      entity_id: s.entity_id,
    }).catch(() => null);
    return {
      entity: s.entity_id,
      name: typeof s.attributes.friendly_name === "string" ? s.attributes.friendly_name : s.entity_id,
      state: s.state,
      live: Boolean(types?.frontend_stream_types?.includes("hls")),
      ptz: Boolean(spec.ptz),
      recordings: Boolean(spec.recordings),
      events: Boolean(spec.events),
    };
  }

  async snapshot(entity: string, width = 960): Promise<{ bytes: Buffer; contentType: string }> {
    const res = await this.#rest(`/api/camera_proxy/${entity}?width=${width}`);
    if (!res.ok) {
      await res.body?.cancel();
      throw new CameraError(
        res.status === 404
          ? `There is no camera ${entity}`
          : `The camera has no picture right now (Home Assistant answered ${res.status}); it may be offline`,
      );
    }
    return {
      bytes: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get("content-type") ?? "image/jpeg",
    };
  }

  async ptz(entity: string, move: { direction?: unknown; steps?: unknown; preset?: unknown }): Promise<string> {
    const domain = this.#cameras[entity]?.ptz;
    if (!domain) throw new CameraError(`${entity} cannot pan or tilt`);
    let service: string;
    let data: Record<string, unknown>;
    if (typeof move.preset === "string" && move.preset.trim()) {
      service = "goto_preset";
      data = { name: move.preset.trim().slice(0, 60) };
    } else {
      const dir = DIRECTIONS[move.direction as Direction];
      if (!dir) throw new CameraError(`direction must be ${Object.keys(DIRECTIONS).join(" / ")}, or give a preset`);
      const steps = move.steps === undefined ? 1 : Number(move.steps);
      if (!Number.isInteger(steps) || steps < 1 || steps > 5)
        throw new CameraError("steps must be an integer from 1 to 5");
      service = "move";
      data = { x: dir[0] * STEP * steps, y: dir[1] * STEP * steps };
    }
    const res = await this.#rest(
      `/api/services/${domain}/${service}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) },
      30_000,
    );
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
      // Not resent: the camera may have turned and only the reply failed.
      throw new CameraError(
        `The camera did not take the command (${res.status}${text ? `: ${text}` : ""}); check the picture before trying again`,
      );
    }
    this.#log.info("camera turned", { entity, service, ...data });
    return service === "move"
      ? `turned ${move.direction}${Number(move.steps ?? 1) > 1 ? ` ×${move.steps}` : ""}`
      : `went to preset ${data.name}`;
  }

  /** A media source folder's file names, briefly cached (the recorder adds one every 10 minutes). */
  async #files(folder: string): Promise<string[]> {
    const cached = this.#lists.get(folder);
    if (cached && Date.now() - cached.at < LIST_TTL_MS) return await cached.files;
    const files = this.#ws<{ children?: Array<{ title?: string; media_content_id?: string; can_play?: boolean }> }>(
      { type: "media_source/browse_media", media_content_id: `media-source://media_source/${folder}` },
      30_000,
    ).then((r) =>
      (r.children ?? [])
        .filter((c) => c.can_play)
        .map(
          (c) =>
            String(c.media_content_id ?? "")
              .split("/")
              .pop() ?? "",
        )
        .filter(Boolean),
    );
    this.#lists.set(folder, { at: Date.now(), files });
    files.catch(() => this.#lists.delete(folder));
    return await files;
  }

  async pieces(entity: string): Promise<RecordingPiece[]> {
    const folder = this.#cameras[entity]?.recordings;
    if (!folder) throw new CameraError(`${entity} has no continuous recording`);
    return piecesOf(await this.#files(folder));
  }

  async events(entity: string): Promise<CameraEvent[]> {
    const folder = this.#cameras[entity]?.events;
    return folder ? eventsOf(await this.#files(folder)) : [];
  }

  /** The recording piece holding a moment, and how far into it the moment is. */
  async locate(
    entity: string,
    at: number,
  ): Promise<{ piece: RecordingPiece; offset: number; next: RecordingPiece | null }> {
    const pieces = await this.pieces(entity);
    const i = pieces.findIndex((p) => p.start <= at && at < p.end);
    if (i < 0) {
      if (!pieces.length) throw new CameraError("There is no recording yet");
      throw new CameraError(
        `Nothing was recorded at ${formatLocal(at)}; the recording covers ${formatLocal(pieces[0]!.start)} to ${formatLocal(pieces.at(-1)!.end)}${pieces.length > 1 ? " (see camera_recordings for gaps)" : ""}`,
      );
    }
    return { piece: pieces[i]!, offset: (at - pieces[i]!.start) / 1000, next: pieces[i + 1] ?? null };
  }

  /**
   * One picture from the recording. The pieces are fragmented MP4 with an index
   * at the end (mfra): only the init segment and the fragment holding the moment
   * are fetched, by range, and decoded (ffmpeg's own index seek over HTTP is slow
   * in older builds). The piece still being written has no index yet and is read
   * over HTTP up to the moment.
   */
  async frame(entity: string, at: number): Promise<Buffer> {
    const { piece, offset } = await this.locate(entity, at);
    const path = `/media/${this.#cameras[entity]!.recordings}/${encodeURIComponent(piece.file)}`;
    const missing = () =>
      new CameraError(
        `No picture at ${formatLocal(at)}${piece.end >= Date.now() - 60_000 ? "; the last seconds may not be written yet, use camera_snapshot for now" : ""}`,
      );
    const output = [
      "-frames:v",
      "1",
      "-vf",
      "scale='min(960,iw)':-2",
      "-q:v",
      "5",
      "-f",
      "image2pipe",
      "-c:v",
      "mjpeg",
      "pipe:1",
    ];
    const indexed = await this.#fragment(path, offset).catch((err) => {
      if (err instanceof CameraError) throw err;
      this.#log.warn("recording index unreadable", {
        entity,
        file: piece.file,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
    const bytes = indexed
      ? await this.#ffmpeg_(
          ["-v", "error", "-nostdin", "-f", "mp4", "-i", "pipe:0", "-ss", indexed.skip.toFixed(2), ...output],
          indexed.data,
        )
      : await this.#ffmpeg_([
          "-v",
          "error",
          "-nostdin",
          "-use_mfra_for",
          "pts",
          "-headers",
          `Authorization: ${this.#auth()}\r\n`,
          "-ss",
          offset.toFixed(2),
          "-i",
          `${this.#base}${path}`,
          ...output,
        ]);
    if (bytes.ok) return bytes.out;
    this.#log.warn("recording frame failed", { entity, file: piece.file, offset, error: bytes.error });
    throw missing();
  }

  async #range(path: string, range: string): Promise<{ bytes: Buffer; total: number }> {
    const res = await this.#rest(path, { headers: { range } }, 30_000);
    if (res.status !== 206) {
      await res.body?.cancel();
      if (res.status === 404) throw new CameraError("This recording is gone (newer recordings replace the oldest)");
      throw new Error(`Home Assistant answered ${res.status} to a range request`);
    }
    return {
      bytes: Buffer.from(await res.arrayBuffer()),
      total: Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1] ?? 0),
    };
  }

  /** A piece's init segment, video track and key frames, from its index at the end; null for a piece without one. */
  async #index(path: string): Promise<PieceIndex | null> {
    const kept = this.#indexes.get(path);
    if (kept) return kept;
    const index = await this.#readIndex(path);
    if (index) {
      // A finished piece never changes; the few a person is watching are kept.
      if (this.#indexes.size >= 16) this.#indexes.delete(this.#indexes.keys().next().value!);
      this.#indexes.set(path, index);
    }
    return index;
  }

  async #readIndex(path: string): Promise<PieceIndex | null> {
    const tail = await this.#range(path, "bytes=-16");
    if (tail.bytes.length !== 16 || tail.bytes.toString("latin1", 4, 8) !== "mfro") return null;
    const mfraSize = tail.bytes.readUInt32BE(12);
    if (mfraSize < 16 || mfraSize > 4 * 1024 * 1024 || !tail.total) return null;
    const [head, mfra] = await Promise.all([
      this.#range(path, "bytes=0-65535"),
      this.#range(path, `bytes=-${mfraSize}`),
    ]);
    const track = videoTrackOf(head.bytes);
    if (!track) return null;
    const points = syncPointsOf(mfra.bytes, track.trackId);
    return points.length ? { head: head.bytes, track, points, dataEnd: tail.total - mfraSize } : null;
  }

  /** The init segment and fragments `from` to `to` (exclusive), as one playable fragmented MP4. */
  async #cut(path: string, index: PieceIndex, from: number, to: number): Promise<Buffer> {
    const start = index.points[from]!.offset;
    const end = index.points[to]?.offset ?? index.dataEnd;
    const body = await this.#range(path, `bytes=${start}-${end - 1}`);
    return Buffer.concat([
      index.head.subarray(0, index.track.initEnd),
      rebaseFragments(body.bytes, start - index.track.initEnd),
    ]);
  }

  /** The last key frame at or before `seconds` into the piece. */
  #keyBefore(index: PieceIndex, seconds: number): number {
    let i = 0;
    while (i + 1 < index.points.length && index.points[i + 1]!.time / index.track.timescale <= seconds) i += 1;
    return i;
  }

  /** The init segment and the fragments from the last key frame before `seconds`; null for a piece without an index. */
  async #fragment(path: string, seconds: number): Promise<{ data: Buffer; skip: number } | null> {
    const index = await this.#index(path);
    if (!index) return null;
    const i = this.#keyBefore(index, seconds);
    // Two fragments, so a moment near a fragment's end still has frames after it.
    const data = await this.#cut(path, index, i, i + 2);
    return { data, skip: Math.max(0, seconds - index.points[i]!.time / index.track.timescale) };
  }

  /** The fragments covering `start` to `end` seconds into the piece, from the key frame at or before `start`; null without an index. */
  async #span(path: string, start: number, end: number): Promise<{ data: Buffer; start: number } | null> {
    const index = await this.#index(path);
    if (!index) return null;
    const i = this.#keyBefore(index, start);
    let j = i + 1;
    while (j < index.points.length && index.points[j]!.time / index.track.timescale < end) j += 1;
    return { data: await this.#cut(path, index, i, j), start: index.points[i]!.time / index.track.timescale };
  }

  /**
   * A clip of the continuous recording, `from` to `to` (local ms), with its sound and without
   * re-encoding: each piece gives the fragments covering its part, from the key frame before it
   * (only those bytes are fetched, by range), the parts are joined and the result made to play
   * from the start (faststart). The piece still being written has no index and is read over HTTP.
   */
  async clip(
    entity: string,
    from: number,
    to: number,
  ): Promise<{ bytes: Buffer; start: number; end: number; gaps: Array<[number, number]> }> {
    const folder = this.#cameras[entity]?.recordings;
    if (!folder) throw new CameraError(`${entity} has no continuous recording`);
    const pieces = (await this.pieces(entity)).filter((p) => p.end > from && p.start < to);
    if (!pieces.length) await this.locate(entity, from); // says what the recording covers
    if (!pieces.length) throw new CameraError(`Nothing was recorded from ${formatLocal(from)} to ${formatLocal(to)}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-clip-"));
    const copy = ["-map", "0:v", "-map", "0:a?", "-c", "copy"];
    try {
      const parts: string[] = [];
      const gaps: Array<[number, number]> = [];
      let start = 0;
      let cursor = from;
      for (const piece of pieces) {
        if (piece.start - cursor > 1000) gaps.push([cursor, piece.start]);
        const s = Math.max(from, piece.start);
        const e = Math.min(to, piece.end);
        const media = `/media/${folder}/${encodeURIComponent(piece.file)}`;
        const part = path.join(dir, `part${parts.length}.mp4`);
        const span = await this.#span(media, (s - piece.start) / 1000, (e - piece.start) / 1000).catch((err) => {
          if (err instanceof CameraError) throw err;
          this.#log.warn("recording index unreadable", {
            entity,
            file: piece.file,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        });
        const partStart = span ? piece.start + span.start * 1000 : s;
        const cut = span
          ? await this.#ffmpegTo(
              ["-f", "mp4", "-i", "pipe:0", "-t", ((e - partStart) / 1000).toFixed(3), ...copy, part],
              span.data,
            )
          : await this.#ffmpegTo([
              "-use_mfra_for",
              "pts",
              "-headers",
              `Authorization: ${this.#auth()}\r\n`,
              "-ss",
              ((s - piece.start) / 1000).toFixed(2),
              "-i",
              `${this.#base}${media}`,
              "-t",
              ((e - s) / 1000).toFixed(3),
              ...copy,
              part,
            ]);
        if (!cut.ok || !fs.statSync(part, { throwIfNoEntry: false })?.size) {
          this.#log.warn("recording clip failed", { entity, file: piece.file, error: cut.ok ? "empty" : cut.error });
          throw new CameraError(
            `Could not cut ${formatLocal(s)} to ${formatLocal(e)} from the recording${piece.end >= Date.now() - 60_000 ? "; the last seconds may not be written yet" : ""}`,
          );
        }
        if (!parts.length) start = partStart;
        parts.push(part);
        cursor = Math.max(cursor, e);
      }
      if (to - cursor > 1000) gaps.push([cursor, to]);
      const out = path.join(dir, "clip.mp4");
      let input: string[] = ["-i", parts[0]!];
      if (parts.length > 1) {
        const list = path.join(dir, "parts.txt");
        fs.writeFileSync(list, parts.map((p) => `file '${p}'`).join("\n"));
        input = ["-f", "concat", "-safe", "0", "-i", list];
      }
      const joined = await this.#ffmpegTo([...input, ...copy, "-movflags", "+faststart", out]);
      if (!joined.ok) {
        this.#log.warn("recording clip join failed", { entity, error: joined.error });
        throw new CameraError("Could not put the clip together");
      }
      return { bytes: fs.readFileSync(out), start, end: cursor, gaps };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** ffmpeg writing a file (the last argument); a clip of several minutes may take a while. */
  async #ffmpegTo(args: string[], input?: Buffer): Promise<{ ok: true } | { ok: false; error: string }> {
    return await new Promise((resolve, reject) => {
      const child = spawn(this.#ffmpeg, ["-v", "error", "-nostdin", "-y", ...args], {
        stdio: [input ? "pipe" : "ignore", "ignore", "pipe"],
      });
      let err = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), CLIP_TIMEOUT_MS);
      child.stderr!.on("data", (c: Buffer) => {
        err = (err + c.toString()).slice(-500);
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new CameraError(`Cannot read the recording (${e.message})`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? { ok: true } : { ok: false, error: err.trim() || `exit ${code}` });
      });
      if (input) {
        child.stdin!.on("error", () => undefined);
        child.stdin!.end(input);
      }
    });
  }

  async #ffmpeg_(args: string[], input?: Buffer): Promise<{ ok: true; out: Buffer } | { ok: false; error: string }> {
    return await new Promise((resolve, reject) => {
      const child = spawn(this.#ffmpeg, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
      const out: Buffer[] = [];
      let err = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
      child.stdout!.on("data", (c: Buffer) => out.push(c));
      child.stderr!.on("data", (c: Buffer) => {
        err = (err + c.toString()).slice(-500);
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new CameraError(`Cannot read the recording (${e.message})`));
      });
      child.on("close", () => {
        clearTimeout(timer);
        const bytes = Buffer.concat(out);
        resolve(bytes.length ? { ok: true, out: bytes } : { ok: false, error: err.trim() });
      });
      if (input) {
        child.stdin!.on("error", () => undefined); // ffmpeg stops reading once it has its frame
        child.stdin!.end(input);
      }
    });
  }

  /** Start (or join) HA's HLS stream for a camera; the token is the stream's only credential. */
  async liveToken(entity: string): Promise<string> {
    const r = await this.#ws<{ url?: string }>({ type: "camera/stream", entity_id: entity, format: "hls" }, 30_000);
    const token = /^\/api\/hls\/([a-f0-9]{16,128})\/master_playlist\.m3u8$/.exec(r.url ?? "")?.[1];
    if (!token) throw new CameraError("This camera has no live video here");
    const now = Date.now();
    for (const [t, used] of this.#hls) if (now - used > HLS_IDLE_MS) this.#hls.delete(t);
    this.#hls.set(token, now);
    return token;
  }

  /** Relay one HLS request of a stream this process handed out (playlists block for low latency, so no short timeout). */
  async proxyHls(token: string, file: string, query: string, res: http.ServerResponse): Promise<void> {
    if (
      !this.#hls.has(token) ||
      !/^(?:master_playlist\.m3u8|playlist\.m3u8|init\.mp4|segment\/\d+(?:\.\d+)?\.m4s)$/.test(file)
    ) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
      return;
    }
    this.#hls.set(token, Date.now());
    const q = new URLSearchParams(query);
    const passed = new URLSearchParams([...q].filter(([k]) => k.startsWith("_HLS_")));
    let backend: Response;
    try {
      backend = await fetch(`${this.#base}/api/hls/${token}/${file}${passed.size ? `?${passed}` : ""}`, {
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "camera_unavailable" }));
      return;
    }
    res.writeHead(backend.status, {
      "content-type": backend.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    if (backend.body)
      Readable.fromWeb(backend.body as never)
        .on("error", () => res.destroy())
        .pipe(res);
    else res.end();
  }

  /** A piece's playlist (see playlistOf); null for the piece still being written, which has no index yet. */
  async playlist(entity: string, piece: RecordingPiece): Promise<string | null> {
    const folder = this.#cameras[entity]?.recordings;
    if (!folder || !PIECE.test(piece.file)) throw new CameraError("not_found");
    const index = await this.#index(`/media/${folder}/${encodeURIComponent(piece.file)}`);
    return index && playlistOf(index, encodeURIComponent(piece.file), (piece.end - piece.start) / 1000);
  }

  /** One of a playlist's segments: the piece's bytes `from` to `to` (exclusive), made playable on their own. */
  async segment(entity: string, file: string, from: number, to: number): Promise<Buffer> {
    const folder = this.#cameras[entity]?.recordings;
    if (!folder || !PIECE.test(file) || !(from >= 0 && to > from && to - from <= MAX_SEGMENT_BYTES))
      throw new CameraError("not_found");
    const body = await this.#range(`/media/${folder}/${encodeURIComponent(file)}`, `bytes=${from}-${to - 1}`).catch(
      (err) => {
        throw err instanceof CameraError ? new CameraError("not_found") : err;
      },
    );
    return segmentOf(body.bytes, from);
  }

  /** Relay a recording piece to a video element, with ranges so it can seek. */
  async proxyPiece(entity: string, file: string, range: string | undefined, res: http.ServerResponse): Promise<void> {
    const folder = this.#cameras[entity]?.recordings;
    if (!folder || !PIECE.test(file)) throw new CameraError("not_found");
    const backend = await this.#rest(
      `/media/${folder}/${encodeURIComponent(file)}`,
      { headers: range && /^bytes=\d*-\d*$/.test(range) ? { range } : {} },
      60_000,
    );
    if (backend.status !== 200 && backend.status !== 206) {
      await backend.body?.cancel();
      throw new CameraError(backend.status === 404 ? "not_found" : `Home Assistant answered ${backend.status}`);
    }
    const headers: Record<string, string> = {
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=300",
    };
    for (const h of ["content-length", "content-range"]) {
      const v = backend.headers.get(h);
      if (v) headers[h] = v;
    }
    res.writeHead(backend.status, headers);
    if (backend.body)
      Readable.fromWeb(backend.body as never)
        .on("error", () => res.destroy())
        .pipe(res);
    else res.end();
  }

  // ------------------------------------------------------------ MCP tools

  async tool(name: string, args: Record<string, unknown>, username: string, files?: ClipTarget): Promise<ToolResult> {
    try {
      switch (name) {
        case "camera_recording_clip":
          return text(await this.#toolClip(args, username, files));
        case "camera_list":
          return text(await toolHandlers.toolList.call(this, username));
        case "camera_snapshot":
          return await toolHandlers.toolSnapshot.call(this, args, username);
        case "camera_ptz":
          return await toolHandlers.toolPtz.call(this, args, username);
        case "camera_recordings":
          return text(await toolHandlers.toolRecordings.call(this, args, username));
        case "camera_recording_frames":
          return await toolHandlers.toolFrames.call(this, args, username);
        default:
          return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof CameraError)) this.#log.warn("camera tool failed", { tool: name, error: message });
      return { content: [{ type: "text", text: message }], isError: true };
    }
  }

  async #toolClip(args: Record<string, unknown>, username: string, target: ClipTarget | undefined): Promise<string> {
    const camera = await this.camera(args.camera, username);
    if (!target) throw new CameraError("Clips cannot be saved here");
    if (!camera.recordings) throw new CameraError(`${camera.name} has no continuous recording`);
    const from = parseLocal(args.from);
    const to = parseLocal(args.to);
    if (from === null || to === null) throw new CameraError("from and to must be local times like 2026-11-03 11:55:30");
    if (to <= from) throw new CameraError("to must be after from");
    if (to - from > MAX_CLIP_SECONDS * 1000)
      throw new CameraError(
        `A clip is at most ${MAX_CLIP_SECONDS / 60} minutes; cut a longer stretch into several clips`,
      );
    if (to > Date.now())
      throw new CameraError(`${formatLocal(to)} has not happened yet (now ${formatLocal(Date.now())})`);
    const file = clipPath(args.path, target.workspace, camera.entity, from);
    const clip = await this.clip(camera.entity, from, to);
    await (await target.files()).write(file, clip.bytes);
    this.#log.info("recording clip saved", {
      entity: camera.entity,
      seconds: Math.round((clip.end - clip.start) / 1000),
      bytes: clip.bytes.length,
    });
    const out = [
      `Clip saved: ${file}`,
      `${camera.name}, ${formatLocal(clip.start)} to ${formatLocal(clip.end)} (${Math.round((clip.end - clip.start) / 1000)} s, ${megabytes(clip.bytes.length)}, with sound if the camera recorded it).`,
    ];
    if (clip.start < from - 500)
      out.push(`It starts at the key frame ${((from - clip.start) / 1000).toFixed(1)} s before ${formatLocal(from)}.`);
    if (clip.gaps.length)
      out.push(
        `Not recorded, so not in the clip: ${clip.gaps.map(([a, b]) => `${formatLocal(a)} to ${formatLocal(b)}`).join("; ")}.`,
      );
    out.push(`Put it in your reply as a link on a line of its own: [description](${file})`);
    return out.join("\n");
  }
}

/** Where a clip is saved: the account's workspace. */
export interface ClipTarget {
  workspace: string;
  files: () => Promise<ClipFiles>;
}

function clipPath(raw: unknown, workspace: string, entity: string, at: number): string {
  const root = workspace.replace(/\/$/, "");
  if (raw === undefined || raw === null || raw === "") {
    return `${root}/camera/${entity.replace(/^camera\./, "")}-${formatLocal(at).replace(/-/g, "").replace(" ", "-").replace(/:/g, "")}.mp4`;
  }
  const checked = requireWorkspaceFilePath(String(raw), root);
  if (!checked.ok) throw new CameraError(`path: ${checked.message}`);
  if (!/\.mp4$/i.test(checked.path)) throw new CameraError("path must end in .mp4");
  return checked.path;
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
