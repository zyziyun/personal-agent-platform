/**
 * The public side on the workspace origin: routes `/u/<username>/share/<name>/...` to the page's
 * `.data`, `.api`, `.auth`, `.ai` and `.decide` handlers, and serves the page's own files under a
 * CSP sandbox with no session involved.
 */

import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { requestLocale, t } from "../../i18n/index.js";
import { serveApi } from "./collaborators.js";
import { API_HEADERS, DATA_HEADERS, PAGE_HEADERS } from "./http.js";
import { CONTENT_TYPES, GUIDE, SHARE_NAME, safeSegments } from "./model.js";
import type { ShareStore } from "./store.js";
import { serveData } from "./tables.js";
import { serveAi, serveAuth, serveDecide } from "./visitors.js";

/** The public side: `/u/<username>/share/<name>/...` on the workspace origin, no session involved. */
export function servePublic(store: ShareStore) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.paCtx?.kind !== "workspace") return next();
    const url = req.originalUrl;
    const q = url.indexOf("?");
    const pathname = q < 0 ? url : url.slice(0, q);
    const query = q < 0 ? "" : url.slice(q + 1);
    const m = /^\/u\/([A-Za-z0-9_-]{2,40})\/share(?:\/([^/]*)(\/.*)?)?$/.exec(pathname);
    if (!m) return next();
    const [, username, rawName, rest] = m;
    const dataPath = rawName && SHARE_NAME.test(rawName) && rest !== undefined ? /^\/\.data(\/.*)?$/.exec(rest) : null;
    const apiPath = rawName && SHARE_NAME.test(rawName) && rest !== undefined ? /^\/\.api(\/.*)?$/.exec(rest) : null;
    const authPath = rawName && SHARE_NAME.test(rawName) && rest !== undefined ? /^\/\.auth(\/.*)?$/.exec(rest) : null;
    const aiPath = rawName && SHARE_NAME.test(rawName) && rest !== undefined ? /^\/\.ai(\/.*)?$/.exec(rest) : null;
    const decidePath =
      rawName && SHARE_NAME.test(rawName) && rest !== undefined ? /^\/\.decide(\/.*)?$/.exec(rest) : null;
    if (authPath || aiPath || decidePath) {
      const userId = store.userIdOf(username!);
      if (!userId)
        return void res
          .status(404)
          .set(DATA_HEADERS)
          .send(JSON.stringify({ error: "PAGE_NOT_FOUND", message: "The page does not exist" }));
      if (authPath) return serveAuth(store, req, res, userId, rawName!, authPath[1] ?? "", query);
      if (decidePath) return void serveDecide(store, req, res, userId, rawName!, decidePath[1] ?? "");
      void serveAi(store, req, res, userId, rawName!, aiPath![1] ?? "");
      return;
    }
    if (apiPath) {
      const userId = store.userIdOf(username!);
      if (!userId)
        return void res
          .status(401)
          .set(API_HEADERS)
          .send(JSON.stringify({ error: "UNAUTHORIZED", message: "This needs a collaborator token for this page" }));
      void serveApi(store, req, res, userId, rawName!, apiPath[1] ?? "", query);
      return;
    }
    if (dataPath) {
      const userId = store.userIdOf(username!);
      if (!userId)
        return void res
          .status(404)
          .set(DATA_HEADERS)
          .send(JSON.stringify({ error: "PAGE_NOT_FOUND", message: "The page does not exist" }));
      void serveData(store, req, res, userId, rawName!, dataPath[1] ?? "", query);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const notFound = () => {
      res
        .status(404)
        .set({ ...PAGE_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
        .send(t(requestLocale(req.headers)).http.share.notFound);
    };
    const userId = store.userIdOf(username!);
    if (!userId) return notFound();
    // `share?<name>` is the short form of the page address.
    if (rawName === undefined) {
      return SHARE_NAME.test(query) ? res.redirect(302, `/u/${username}/share/${query}/`) : notFound();
    }
    if (!SHARE_NAME.test(rawName) || !store.disk.live(userId, rawName)) return notFound();
    // Relative links inside the page need the trailing slash.
    if (rest === undefined) return res.redirect(301, `/u/${username}/share/${rawName}/${q < 0 ? "" : url.slice(q)}`);
    let rel: string;
    try {
      rel = decodeURIComponent(rest.slice(1));
    } catch {
      return notFound();
    }
    if (rel === "" || rel.endsWith("/")) rel += "index.html";
    const segments = safeSegments(rel);
    // The guide is for the agents working on the page, not its visitors (any case: the disk may not care).
    if (!segments || segments.join("/").toLowerCase() === GUIDE.toLowerCase()) return notFound();
    const pageDir = path.join(store.disk.userDir(userId), rawName);
    const file = path.join(pageDir, ...segments);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      return notFound();
    }
    if (!stat.isFile() || !file.startsWith(pageDir + path.sep)) return notFound();
    // A visit is a page's document (not its scripts and pictures), recorded against the page's owner and not as their activity.
    if (req.method === "GET" && segments.join("/") === "index.html")
      store.analytics?.trackOnce(`visit:${req.paCtx?.ip ?? ""}:${userId}:${rawName}`, 30 * 60_000, "sharepage_visit", {
        userId,
      });
    // Publishing writes every file anew, so a file's size and time name its version. Weak, because the
    // CDN in front compresses pages and drops a strong ETag when it does (a weak one it keeps).
    const tag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    const etag = `W/${tag}`;
    const ifNoneMatch = req.headers["if-none-match"];
    const known = String(ifNoneMatch ?? "")
      .split(",")
      .map((t) => t.trim().replace(/^W\//, ""));
    const since = ifNoneMatch === undefined ? Date.parse(String(req.headers["if-modified-since"] ?? "")) : NaN;
    if (known.includes(tag) || Math.floor(stat.mtimeMs / 1000) * 1000 <= since) {
      res
        .status(304)
        .set({ ...PAGE_HEADERS, etag, "last-modified": stat.mtime.toUTCString() })
        .end();
      return;
    }
    res.status(200).set({
      ...PAGE_HEADERS,
      etag,
      "last-modified": stat.mtime.toUTCString(),
      "content-type": CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(stat.size),
    });
    if (req.method === "HEAD") return res.end();
    const stream = fs.createReadStream(file).on("error", () => res.destroy());
    res.on("close", () => stream.destroy()); // an aborted download would otherwise keep the fd open
    stream.pipe(res);
  };
}
