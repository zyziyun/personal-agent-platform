/**
 * A page on disk: `shares/<userId>/<name>/` holds the files of its live version and a `.meta.json`;
 * the versions publishes replaced are kept under `.versions/<name>/<updatedAt>/`. Publishing builds
 * a new version beside the live one and swaps it in, so a reader never sees a half-written page.
 *
 * Nothing here knows about tables, collaborators or HTTP: `ShareStore` adds those.
 */

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DataError } from "../sharepages.js";
import {
  COVER,
  COVER_MAX_BYTES,
  GUIDE,
  GUIDE_MAX,
  HISTORY_LIMITS,
  META,
  PROMPT_MAX,
  PROMPT_NAME,
  SHARE_LIMITS,
  SHARE_NAME,
  ShareError,
  VERSIONS,
  VERSION_AT,
  coverType,
  safeSegments,
  type PageMeta,
  type PageVersion,
  type PublishInput,
  type ShareFile,
} from "./model.js";

export class PageFiles {
  #root: string;
  #history: typeof HISTORY_LIMITS;
  /** The last `retiredAt` given out: each is later than the one before, so two versions replaced in the same millisecond still have an order. */
  #retired = 0;

  constructor(root: string, history: typeof HISTORY_LIMITS) {
    this.#root = root;
    this.#history = history;
  }

  userDir(userId: string): string {
    return path.join(this.#root, userId);
  }

  /** The live version's metadata, or null when the page does not exist. */
  meta(userId: string, name: string): PageMeta | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.userDir(userId), name, META), "utf8")) as PageMeta;
    } catch {
      return null;
    }
  }

  /** The names in the account's folder that can be pages (some may lack metadata). */
  names(userId: string): string[] {
    try {
      return fs.readdirSync(this.userDir(userId)).filter((n) => SHARE_NAME.test(n));
    } catch {
      return [];
    }
  }

  /** How many pages the account has. */
  count(userId: string): number {
    return this.names(userId).filter((name) => this.meta(userId, name) !== null).length;
  }

  /** The page's AGENTS.md, if it has one. */
  guide(userId: string, name: string): string | null {
    try {
      const file = path.join(this.userDir(userId), name, GUIDE);
      if (fs.statSync(file).size > GUIDE_MAX)
        return `(${GUIDE} is larger than ${GUIDE_MAX / 1024} KB; read it from the pulled files)`;
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }

  /** The page's prompt for its AI answers, or null when it has none of that name. */
  prompt(userId: string, page: string, name: string): string | null {
    if (!PROMPT_NAME.test(name)) return null;
    try {
      const file = path.join(this.userDir(userId), page, "prompts", `${name}.md`);
      if (fs.statSync(file).size > PROMPT_MAX)
        throw new DataError(413, "PROMPT_TOO_LARGE", `prompts/${name}.md is larger than ${PROMPT_MAX / 1024} KB`);
      return fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err instanceof DataError) throw err;
      return null;
    }
  }

  /**
   * Write a page's files as its new version (see `ShareStore.publish`); returns the new metadata and
   * whether the page was created.
   */
  write(userId: string, name: string, input: PublishInput, by?: string): { meta: PageMeta; created: boolean } {
    if (!SHARE_NAME.test(name))
      throw new ShareError(
        400,
        "The page name can only use lowercase letters, digits, and hyphens (at most 63 characters)",
      );
    if (!Array.isArray(input.files) || input.files.length === 0) throw new ShareError(400, "No files");
    if (input.files.length > SHARE_LIMITS.files)
      throw new ShareError(413, `The number of files exceeds the limit of ${SHARE_LIMITS.files}`);
    const files: Array<{ segments: string[]; data: Buffer }> = [];
    const seen = new Set<string>();
    let bytes = 0;
    for (const f of input.files as ShareFile[]) {
      const segments = typeof f?.path === "string" ? safeSegments(f.path) : null;
      if (!segments || typeof f.data !== "string")
        throw new ShareError(400, `Invalid file path: ${String(f?.path).slice(0, 100)}`);
      const key = segments.join("/");
      if (seen.has(key)) throw new ShareError(400, `Duplicate file: ${key}`);
      seen.add(key);
      const data = Buffer.from(f.data, "base64");
      bytes += data.byteLength;
      if (bytes > SHARE_LIMITS.bytes)
        throw new ShareError(413, `The total page size exceeds the limit of ${SHARE_LIMITS.bytes / 1024 / 1024} MB`);
      files.push({ segments, data });
    }
    if (!seen.has("index.html")) throw new ShareError(400, "The page folder must contain index.html");

    const userDir = this.userDir(userId);
    fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
    const target = path.join(userDir, name);
    if (!fs.existsSync(target) && this.count(userId) >= SHARE_LIMITS.pages) {
      throw new ShareError(
        409,
        `The number of shared pages has reached the limit of ${SHARE_LIMITS.pages}; delete pages that are no longer used first`,
      );
    }
    // Build beside the target and swap, so a reader never sees a half-written page.
    const staging = path.join(userDir, `.staging-${randomBytes(6).toString("hex")}`);
    // Every file of a version carries its time, a whole second after the last version's: browsers
    // revalidate by Last-Modified (seconds) where the CDN drops the ETag, and must never take a
    // version published within the same second for the one they hold.
    const before = this.meta(userId, name);
    if (before) this.#checkBase(before, input, by);
    else if (by) throw new ShareError(404, "The page does not exist");
    // A folder that holds a version of a page deleted since (in the console or with delete) does not bring it back by itself.
    else if (typeof input.baseUpdatedAt === "number" && input.force !== true) {
      throw new ShareError(
        409,
        "This page was deleted after this folder's version was published (in the console or with delete). Ask the user before publishing it again; publish with --force creates it anew, with no data",
      );
    }
    // One line (it is shown in lists and told to agents); without one the page keeps the title it has.
    const given =
      typeof input.title === "string"
        ? input.title
            .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
            .trim()
            .slice(0, 200)
        : "";
    const title = given || before?.title || name;
    const updatedAt = this.#nextUpdatedAt(before);
    try {
      for (const f of files) {
        const file = path.join(staging, ...f.segments);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, f.data);
        fs.utimesSync(file, updatedAt / 1000, updatedAt / 1000);
      }
      // A page the owner took offline stays offline: only they put it back.
      const meta: PageMeta = {
        title,
        files: files.length,
        bytes,
        updatedAt,
        updatedBy: by ?? null,
        offlineAt: before?.offlineAt ?? null,
      };
      fs.writeFileSync(path.join(staging, META), JSON.stringify(meta));
      // The old cover stays until the new one is rendered.
      // Its time is its version: the console keeps showing the copy it has.
      try {
        const old = fs.statSync(path.join(target, COVER));
        fs.copyFileSync(path.join(target, COVER), path.join(staging, COVER));
        fs.utimesSync(path.join(staging, COVER), old.mtimeMs / 1000, old.mtimeMs / 1000);
      } catch {
        /* no cover yet */
      }
      this.#swap(userId, name, staging, before);
      return { meta, created: !before };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /** A new version's time: now, and a whole second after the version it replaces (see publish). */
  #nextUpdatedAt(before: PageMeta | null): number {
    return Math.max(Date.now(), (Math.floor((before?.updatedAt ?? 0) / 1000) + 1) * 1000);
  }

  #versionsDir(userId: string, name: string): string {
    return path.join(this.userDir(userId), VERSIONS, name);
  }

  /**
   * Put a built version in the page's place. The version it replaces goes to the page's history
   * (`.versions/<name>/<its updatedAt>/`, marked with when it was replaced); a page folder without
   * usable metadata is simply removed, since the history could never list, prune or count it.
   */
  #swap(userId: string, name: string, staging: string, before: PageMeta | null): void {
    const target = path.join(this.userDir(userId), name);
    let kept: string | null = null;
    if (fs.existsSync(target)) {
      if (before && Number.isSafeInteger(before.updatedAt) && VERSION_AT.test(String(before.updatedAt))) {
        const dir = this.#versionsDir(userId, name);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        kept = path.join(dir, String(before.updatedAt));
        if (fs.existsSync(kept)) fs.rmSync(kept, { recursive: true, force: true });
        fs.renameSync(target, kept);
      } else {
        const retired = path.join(this.userDir(userId), `.retired-${randomBytes(6).toString("hex")}`);
        fs.renameSync(target, retired);
        fs.rmSync(retired, { recursive: true, force: true });
      }
    }
    fs.renameSync(staging, target);
    // Keeping history must never fail a publish.
    try {
      if (kept && before) {
        this.#retired = Math.max(Date.now(), this.#retired + 1);
        fs.writeFileSync(path.join(kept, META), JSON.stringify({ ...before, retiredAt: this.#retired }));
      }
      this.#prune(userId, name);
    } catch {
      /* the next publish tries again */
    }
  }

  /** A kept version's metadata, or null when it cannot be read. */
  #versionMeta(dir: string): PageMeta | null {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, META), "utf8")) as PageMeta;
      return meta && typeof meta === "object" && typeof meta.updatedAt === "number" ? meta : null;
    } catch {
      return null;
    }
  }

  /** The kept versions of a page, newest first. */
  #kept(userId: string, name: string): Array<{ at: number; dir: string }> {
    const root = this.#versionsDir(userId, name);
    let names: string[];
    try {
      names = fs.readdirSync(root).filter((n) => VERSION_AT.test(n));
    } catch {
      return [];
    }
    return names.map((n) => ({ at: Number(n), dir: path.join(root, n) })).sort((a, b) => b.at - a.at);
  }

  /**
   * Keep the page's most recent versions, then the account's history within its total size, dropping
   * the versions replaced longest ago first: a page left alone for months still keeps the version a
   * bad publish just replaced, however old that version is.
   */
  #prune(userId: string, name: string): void {
    for (const old of this.#kept(userId, name).slice(this.#history.perPage))
      fs.rmSync(old.dir, { recursive: true, force: true });
    const all: Array<{ at: number; dir: string; size: number; retiredAt: number }> = [];
    let pages: string[];
    try {
      pages = fs.readdirSync(path.join(this.userDir(userId), VERSIONS));
    } catch {
      return;
    }
    for (const page of pages) {
      for (const v of this.#kept(userId, page)) {
        const meta = this.#versionMeta(v.dir);
        if (!meta) {
          fs.rmSync(v.dir, { recursive: true, force: true });
          continue;
        }
        let cover = 0;
        try {
          cover = fs.statSync(path.join(v.dir, COVER)).size;
        } catch {
          /* no cover */
        }
        all.push({
          ...v,
          size: (Number(meta.bytes) || 0) + cover,
          retiredAt: Number.isFinite(meta.retiredAt) ? meta.retiredAt! : v.at,
        });
      }
    }
    let total = all.reduce((n, v) => n + v.size, 0);
    for (const v of all.sort((a, b) => a.retiredAt - b.retiredAt || a.at - b.at)) {
      if (total <= this.#history.accountBytes) break;
      fs.rmSync(v.dir, { recursive: true, force: true });
      total -= v.size;
    }
  }

  /** The versions publishes replaced, newest first; null when the page does not exist. */
  versions(userId: string, name: string): PageVersion[] | null {
    if (!this.exists(userId, name)) return null;
    return this.#kept(userId, name).flatMap(({ at, dir }) => {
      const meta = this.#versionMeta(dir);
      return meta
        ? [
            {
              at,
              title: meta.title,
              files: meta.files,
              bytes: meta.bytes,
              updatedBy: meta.updatedBy ?? null,
              restoredFrom: meta.restoredFrom ?? null,
            },
          ]
        : [];
    });
  }

  /**
   * Make a kept version the live page again: its files (and the cover it had) become a new version,
   * so visitors get it at once and anyone holding the replaced version must pull first. The replaced
   * version goes to the history like any other, so a restore can be undone; the data is not touched.
   */
  restore(userId: string, name: string, at: string): PageMeta {
    const current = SHARE_NAME.test(name) ? this.meta(userId, name) : null;
    if (!current) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
    const missing = () => new DataError(404, "VERSION_NOT_FOUND", "No such version");
    if (!VERSION_AT.test(at)) throw missing();
    const root = path.resolve(this.#versionsDir(userId, name));
    const dir = path.resolve(root, at);
    if (!dir.startsWith(root + path.sep)) throw missing();
    let isDir = false;
    try {
      isDir = fs.lstatSync(dir).isDirectory();
    } catch {
      /* none */
    }
    const version = isDir ? this.#versionMeta(dir) : null;
    if (!version) throw missing();
    const staging = path.join(this.userDir(userId), `.staging-${randomBytes(6).toString("hex")}`);
    try {
      fs.cpSync(dir, staging, { recursive: true });
      const updatedAt = this.#nextUpdatedAt(current);
      const touch = (d: string) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (d === staging && (entry.name === META || entry.name === COVER)) continue;
          if (entry.isDirectory()) touch(full);
          else if (entry.isFile()) fs.utimesSync(full, updatedAt / 1000, updatedAt / 1000);
        }
      };
      touch(staging);
      const meta: PageMeta = {
        title: version.title,
        files: version.files,
        bytes: version.bytes,
        updatedAt,
        updatedBy: null,
        restoredFrom: Number(at),
        offlineAt: current.offlineAt ?? null,
      };
      fs.writeFileSync(path.join(staging, META), JSON.stringify(meta));
      // The cover it had, as a new one (the console fetches it again); without one, none.
      const cover = path.join(staging, COVER);
      if (fs.existsSync(cover)) {
        const now = Date.now() / 1000;
        fs.utimesSync(cover, now, now);
      }
      this.#swap(userId, name, staging, current);
      return meta;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /** A new version replaces the one it was made from, never one published since by someone else. */
  #checkBase(before: PageMeta, input: PublishInput, by?: string): void {
    const base = typeof input.baseUpdatedAt === "number" ? input.baseUpdatedAt : null;
    const last = `${new Date(before.updatedAt).toISOString()} by ${before.updatedBy ? `collaborator "${before.updatedBy}"` : "the owner"}`;
    if (by && base === null)
      throw new ShareError(
        409,
        `Pull the page first and publish on top of that version (baseUpdatedAt); it was last published ${last}`,
      );
    if (input.force === true && !by) return;
    if (base !== null && base !== before.updatedAt)
      throw new ShareError(
        409,
        `The page changed since the version you have (last published ${last}): pull it again, redo your change on that version, then publish`,
      );
    if (base === null && before.updatedBy)
      throw new ShareError(
        409,
        `The page was last published ${last}: pull it first so that change is not lost (or publish with --force to replace it anyway)`,
      );
  }

  /** When the page's cover was last written, or null without one. */
  coverAt(userId: string, name: string): number | null {
    try {
      return Math.floor(fs.statSync(path.join(this.userDir(userId), name, COVER)).mtimeMs);
    } catch {
      return null;
    }
  }

  /** Keep a picture of the page as its cover (the sandbox renders it after publishing). */
  setCover(userId: string, name: string, data: Buffer): number {
    if (!this.exists(userId, name)) throw new ShareError(404, "The page does not exist");
    if (data.length > COVER_MAX_BYTES) throw new ShareError(413, `A cover is at most ${COVER_MAX_BYTES / 1024} KB`);
    if (!coverType(data)) throw new ShareError(400, "A cover must be a JPEG, PNG or WebP picture");
    const file = path.join(this.userDir(userId), name, COVER);
    const tmp = `${file}.${randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, data);
    // A whole millisecond, so the version survives being copied on republish.
    const at = Date.now() / 1000;
    fs.utimesSync(tmp, at, at);
    fs.renameSync(tmp, file);
    return this.coverAt(userId, name)!;
  }

  /** The page's cover, for the account's own console. */
  cover(userId: string, name: string): { data: Buffer; type: string; at: number } | null {
    if (!this.exists(userId, name)) return null;
    try {
      const data = fs.readFileSync(path.join(this.userDir(userId), name, COVER));
      const type = coverType(data);
      return type ? { data, type, at: this.coverAt(userId, name)! } : null;
    } catch {
      return null;
    }
  }

  exists(userId: string, name: string): boolean {
    return SHARE_NAME.test(name) && fs.existsSync(path.join(this.userDir(userId), name, META));
  }

  /** Whether visitors, signed-in visitors and collaborators reach the page: it exists and is not offline. */
  live(userId: string, name: string): boolean {
    const meta = SHARE_NAME.test(name) ? this.meta(userId, name) : null;
    return Boolean(meta && !meta.offlineAt);
  }

  /**
   * Take a page offline, or put it back: offline, its address and its `.data`, `.auth`, `.ai`, `.decide`
   * and `.api` answer as if it did not exist, while its files, data, collaborators and history stay.
   */
  setOffline(userId: string, name: string, offline: boolean): void {
    const meta = SHARE_NAME.test(name) ? this.meta(userId, name) : null;
    if (!meta) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
    if (Boolean(meta.offlineAt) !== offline) {
      const file = path.join(this.userDir(userId), name, META);
      const tmp = `${file}.${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, JSON.stringify({ ...meta, offlineAt: offline ? Date.now() : null }));
      fs.renameSync(tmp, file);
    }
  }

  /** Delete a page's files and its history; true when the page existed. */
  remove(userId: string, name: string): boolean {
    const target = path.join(this.userDir(userId), name);
    const existed = fs.existsSync(target);
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(this.#versionsDir(userId, name), { recursive: true, force: true });
    return existed;
  }

  /** The published files of a page, to work on it again in the sandbox (`pa-share pull`). */
  files(userId: string, name: string): ShareFile[] | null {
    if (!this.exists(userId, name)) return null;
    const root = path.join(this.userDir(userId), name);
    const out: ShareFile[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
        else if (entry.isFile())
          out.push({ path: rel, data: fs.readFileSync(path.join(dir, entry.name)).toString("base64") });
      }
    };
    walk(root, "");
    return out;
  }
}
