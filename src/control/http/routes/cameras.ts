import type { Request, Response, Router } from "express";
import { CameraError, parseLocal, type HaCameras } from "../../camera/index.js";
import { getUser } from "../../auth/owner.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, ctxOf, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Home Assistant camera cards: live video, pan and tilt, recordings. */
export function mountCamerasRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, db } = scope;
  // Camera cards in messages (HaCameras): live video, pan/tilt and recordings,
  // proxied same-origin and only for the accounts granted Home Assistant.
  const camerasFor = (req: Request, res: Response): { cameras: HaCameras; username: string } | null => {
    const ctx = ctxOf(req);
    const user = ctx.session ? getUser(db, ctx.session.ownerId) : null;
    if (!context.cameras || !user || !cfg.haMcp.accounts.includes(user.username)) {
      res.status(404).json({ error: "camera_unavailable", message: t().http.cameras.notEnabled });
      return null;
    }
    return { cameras: context.cameras, username: user.username };
  };
  const cameraEntity = (req: Request, res: Response): string | null => {
    const entity = param(req, "entity");
    if (/^camera\.[a-z0-9_]+$/.test(entity)) return entity;
    res.status(400).json({ error: "bad_camera" });
    return null;
  };
  const cameraHandler = (
    fn: (req: Request, res: Response, cameras: HaCameras, entity: string, username: string) => Promise<void>,
  ) =>
    asyncHandler(async (req, res) => {
      const granted = camerasFor(req, res);
      const entity = granted && (req.params.token ? "" : cameraEntity(req, res));
      if (!granted || entity === null) return;
      // A camera kept to some accounts (PA_HA_CAMERAS accounts) doesn't exist for the rest.
      if (entity && !granted.cameras.visible(entity, granted.username)) {
        res.status(404).json({ error: "not_found", message: t().http.cameras.notEnabled });
        return;
      }
      try {
        await fn(req, res, granted.cameras, entity, granted.username);
      } catch (err) {
        if (!(err instanceof CameraError)) throw err;
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const notFound = err.message === "not_found";
        res.status(notFound ? 404 : 502).json({
          error: notFound ? "not_found" : "camera_error",
          message: notFound ? t().http.cameras.recordingGone : err.message,
        });
      }
    });
  const cameraTime = (raw: unknown): number | null =>
    typeof raw === "string" && /^\d{12,14}$/.test(raw) ? Number(raw) : parseLocal(raw);
  router.get(
    "/cameras/hls/:token/*file",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (req, res, cameras) => {
      const file = (req.params as { file?: string[] }).file ?? [];
      await cameras.proxyHls(param(req, "token"), file.join("/"), req.url.split("?")[1] ?? "", res);
    }),
  );
  router.get(
    "/cameras/:entity",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (_req, res, cameras, entity, username) => {
      res.setHeader("Cache-Control", "no-store");
      res.json({
        camera: await cameras.camera(entity, username),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
    }),
  );
  router.get(
    "/cameras/:entity/snapshot",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (_req, res, cameras, entity) => {
      const shot = await cameras.snapshot(entity, 1280);
      res.setHeader("Content-Type", shot.contentType);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(shot.bytes);
    }),
  );
  router.get(
    "/cameras/:entity/live",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (_req, res, cameras, entity) => {
      const token = await cameras.liveToken(entity);
      res.setHeader("Cache-Control", "no-store");
      res.json({ url: `/api/cameras/hls/${token}/master_playlist.m3u8` });
    }),
  );
  router.post(
    "/cameras/:entity/ptz",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (req, res, cameras, entity) => {
      const body = (req.body ?? {}) as { direction?: unknown; steps?: unknown; preset?: unknown };
      res.json({
        ok: true,
        done: await cameras.ptz(entity, { direction: body.direction, steps: body.steps, preset: body.preset }),
      });
    }),
  );
  router.get(
    "/cameras/:entity/playback",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (req, res, cameras, entity) => {
      const at = cameraTime(req.query.at);
      if (at === null) {
        res.status(400).json({ error: "bad_time", message: t().http.cameras.badTime });
        return;
      }
      const { piece, offset, next } = await cameras.locate(entity, at);
      // Without an index (the piece still being written, or one cut short) the bare file is played instead.
      const indexed = await cameras.playlist(entity, piece).catch(() => null);
      res.setHeader("Cache-Control", "no-store");
      const url = `/api/cameras/${entity}/recordings/${encodeURIComponent(piece.file)}`;
      res.json({
        url,
        // Seeks without reading the piece from its start (see playlistOf).
        hls: indexed ? `${url}.m3u8` : null,
        offset,
        start: piece.start,
        end: piece.end,
        // The next piece plays on when it follows straight after this one.
        next: next && next.start - piece.end < 60_000 ? next.start : null,
      });
    }),
  );
  router.get(
    "/cameras/:entity/frame",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (req, res, cameras, entity) => {
      const at = cameraTime(req.query.at);
      if (at === null) {
        res.status(400).json({ error: "bad_time" });
        return;
      }
      const bytes = await cameras.frame(entity, at);
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(bytes);
    }),
  );
  // The save button on a recording: a short clip from the moment on screen (camera_recording_clip is the tool for more).
  router.get(
    "/cameras/:entity/clip",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (req, res, cameras, entity) => {
      const at = cameraTime(req.query.at);
      if (at === null) {
        res.status(400).json({ error: "bad_time", message: t().http.cameras.badTime });
        return;
      }
      const seconds = Math.min(600, Math.max(5, Number(req.query.seconds) || 60));
      const clip = await cameras.clip(entity, at, at + seconds * 1000);
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Content-Disposition", "attachment");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(clip.bytes);
    }),
  );
  router.get(
    "/cameras/:entity/recordings/:file",
    requireKind("primary"),
    requireSession,
    cameraHandler(async (req, res, cameras, entity) => {
      const file = param(req, "file");
      if (file.endsWith(".m3u8")) {
        const piece = (await cameras.pieces(entity)).find((p) => p.file === file.slice(0, -5));
        const playlist = piece && (await cameras.playlist(entity, piece));
        if (!playlist) throw new CameraError("not_found");
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "private, max-age=300");
        res.end(playlist);
        return;
      }
      const part = /^(\d{1,12})-(\d{1,12})$/.exec(typeof req.query.part === "string" ? req.query.part : "");
      if (part) {
        const bytes = await cameras.segment(entity, file, Number(part[1]), Number(part[2]));
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.end(bytes);
        return;
      }
      await cameras.proxyPiece(entity, file, req.get("range") ?? undefined, res);
    }),
  );
}
