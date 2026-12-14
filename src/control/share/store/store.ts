import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Config } from "../../config.js";
import type { SharepageData, Caller, TableSummary } from "../sharepages.js";
import type { SharepageAi } from "../sharepageAi.js";
import type { DecisionGateway } from "../../decision.js";
import type { WidgetStore } from "../../widgets/widgets.js";
import type { Analytics } from "../../analytics.js";
import { agentPrompt, describe, invite } from "./collaborators.js";
import { pageReturn } from "./http.js";
import {
  HISTORY_LIMITS,
  SHARE_NAME,
  TOKEN,
  type PageMeta,
  type PageVersion,
  type PublishInput,
  type ShareFile,
  type SharePage,
} from "./model.js";
import { PageFiles } from "./pageFiles.js";
import { servePublic } from "./publicPages.js";
import { handleSandboxApi } from "./sandboxApi.js";
import { dataRequest } from "./tables.js";

/**
 * The account's share pages as one object: the pages on disk (`pageFiles.ts`), their tables
 * (`tables.ts`), the collaborators working on them (`collaborators.ts`), their signed-in visitors
 * (`visitors.ts`), and the two HTTP sides that reach them: the sandbox's (`sandboxApi.ts`) and the
 * public one (`publicPages.ts`).
 */
export class ShareStore {
  #cfg: Config;
  #port: number;
  #tokens = new Map<string, string>();
  #usernameOf: (userId: string) => string | null;
  #userIdOf: (username: string) => string | null;
  /** The pages' files and history on disk; the handlers next to this class read pages through it. */
  readonly disk: PageFiles;
  /** The pages' tables; absent where a store is built without data (tests of the page side only). */
  readonly data?: SharepageData;
  /** AI answers on signed-in visitors' own accounts; absent where the deployment offers none. */
  ai?: Pick<SharepageAi, "answer">;
  /** Jev's decisions for signed-in visitors (on the deployment's key, recorded against them); absent where the deployment offers none. */
  decision?: Pick<DecisionGateway, "decide" | "enabled">;
  /** Components the account's executor builds for its main session (widgets.ts); published over the same token. */
  widgets?: WidgetStore;
  /** Product analytics: publishes and visits (counted once per visitor and page every half hour). */
  analytics?: Pick<Analytics, "track" | "trackOnce">;

  constructor(opts: {
    cfg: Config;
    port: number;
    usernameOf: (userId: string) => string | null;
    userIdOf: (username: string) => string | null;
    data?: SharepageData;
    ai?: Pick<SharepageAi, "answer">;
    /** Smaller history limits, for tests. */
    history?: Partial<typeof HISTORY_LIMITS>;
  }) {
    this.#cfg = opts.cfg;
    this.disk = new PageFiles(path.join(opts.cfg.dataDir, "shares"), { ...HISTORY_LIMITS, ...opts.history });
    this.#port = opts.port;
    this.#usernameOf = opts.usernameOf;
    this.#userIdOf = opts.userIdOf;
    this.data = opts.data;
    this.ai = opts.ai;
  }

  /** The account a page address names (`/u/<username>/...`). */
  userIdOf(username: string): string | null {
    return this.#userIdOf(username);
  }

  usernameOf(userId: string): string | null {
    return this.#usernameOf(userId);
  }

  /** The console's host, where visitors sign in. */
  get primaryHost(): string {
    return this.#cfg.primaryHost;
  }

  /** Give a runtime its publish capability; its sandbox receives the token through `cfg.share`. */
  provision(cfg: Config): void {
    const userId = cfg.runtimeUserId!;
    fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    const file = path.join(cfg.dataDir, "share-token");
    let token: string;
    try {
      token = fs.readFileSync(file, "utf8").trim();
    } catch {
      token = randomBytes(32).toString("hex");
      fs.writeFileSync(file, token, { mode: 0o600, flag: "wx" });
    }
    this.#tokens.set(userId, token);
    cfg.share = { token, endpoint: `http://host.docker.internal:${this.#port}/share/${userId}` };
  }

  /** Whether `supplied` is the share token this account's runtime was provisioned with. */
  hasShareToken(userId: string, supplied: string): boolean {
    const expected = this.#tokens.get(userId);
    return Boolean(expected && TOKEN.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)));
  }

  pageUrl(userId: string, name: string): string {
    return `https://${this.#cfg.workspaceHost}/u/${this.#usernameOf(userId) ?? userId}/share/${name}/`;
  }

  /**
   * Where a signed-in visitor goes back to: the page, or a path inside it (`return`, relative
   * to the page's folder, with its query), carrying the sign-in's outcome in the fragment.
   */
  returnUrl(userId: string, name: string, back: unknown, outcome: string): string {
    return `${this.pageUrl(userId, name)}${pageReturn(back)}#cpv=${encodeURIComponent(outcome)}`;
  }

  /** Where collaborators' agents work on the page. */
  apiUrl(userId: string, name: string): string {
    return `${this.pageUrl(userId, name)}.api`;
  }

  // ------------------------------------------------------------------ pages

  list(userId: string): SharePage[] {
    const names = this.disk.names(userId);
    if (!names.length) return [];
    const tables = this.data?.overview(userId) ?? new Map<string, TableSummary[]>();
    const collaborators = this.data?.collaboratorCounts(userId) ?? new Map<string, number>();
    return names
      .flatMap((name) => {
        const meta = this.disk.meta(userId, name);
        return meta ? [this.#page(userId, name, meta, tables.get(name) ?? [], collaborators.get(name) ?? 0)] : [];
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  #page(userId: string, name: string, meta: PageMeta, tables: TableSummary[], collaborators: number): SharePage {
    return {
      name,
      url: this.pageUrl(userId, name),
      title: meta.title,
      files: meta.files,
      bytes: meta.bytes,
      updatedAt: meta.updatedAt,
      updatedBy: meta.updatedBy ?? null,
      collaborators,
      tables,
      cover: this.disk.coverAt(userId, name),
      restoredFrom: meta.restoredFrom ?? null,
      offlineAt: meta.offlineAt ?? null,
    };
  }

  /** The page as `list` shows it, with its own tables and collaborators looked up. */
  #pageWithData(userId: string, name: string, meta: PageMeta): SharePage {
    return this.#page(
      userId,
      name,
      meta,
      this.data?.tables(userId, name) ?? [],
      this.data?.collaborators(userId, name).length ?? 0,
    );
  }

  /** One page as `list` shows it, or null. */
  page(userId: string, name: string): SharePage | null {
    const meta = SHARE_NAME.test(name) ? this.disk.meta(userId, name) : null;
    return meta ? this.#pageWithData(userId, name, meta) : null;
  }

  /** The page's AGENTS.md, if it has one. */
  guide(userId: string, name: string): string | null {
    return this.disk.guide(userId, name);
  }

  /** The page's prompt for its AI answers, or null when it has none of that name. */
  prompt(userId: string, page: string, name: string): string | null {
    return this.disk.prompt(userId, page, name);
  }

  /**
   * Create or replace a page as a whole; the URL stays the same across updates. `by` is the
   * collaborator publishing, who must build on the current version (`baseUpdatedAt`); the owner
   * naming a version is held to it too, and must not silently replace a collaborator's version.
   */
  publish(userId: string, name: string, input: PublishInput, by?: string): SharePage {
    const { meta, created } = this.disk.write(userId, name, input, by);
    // Published from the account's sandbox or by a collaborator's agent: the agent at work, not a visit to the console.
    this.analytics?.track("sharepage_publish", {
      userId,
      props: { created, collaborator: Boolean(by), via: "agent" },
    });
    return this.#pageWithData(userId, name, meta);
  }

  /** The versions publishes replaced, newest first; null when the page does not exist. */
  versions(userId: string, name: string): PageVersion[] | null {
    return this.disk.versions(userId, name);
  }

  /**
   * Make a kept version the live page again: its files (and the cover it had) become a new version,
   * so visitors get it at once and anyone holding the replaced version must pull first. The replaced
   * version goes to the history like any other, so a restore can be undone; the data is not touched.
   */
  restore(userId: string, name: string, at: string): SharePage {
    return this.#pageWithData(userId, name, this.disk.restore(userId, name, at));
  }

  /** Keep a picture of the page as its cover (the sandbox renders it after publishing). */
  setCover(userId: string, name: string, data: Buffer): number {
    return this.disk.setCover(userId, name, data);
  }

  /** The page's cover, for the account's own console. */
  cover(userId: string, name: string): { data: Buffer; type: string; at: number } | null {
    return this.disk.cover(userId, name);
  }

  exists(userId: string, name: string): boolean {
    return this.disk.exists(userId, name);
  }

  /**
   * Take a page offline, or put it back: offline, its address and its `.data`, `.auth`, `.ai`, `.decide`
   * and `.api` answer as if it did not exist, while its files, data, collaborators and history stay.
   */
  setOffline(userId: string, name: string, offline: boolean): SharePage {
    this.disk.setOffline(userId, name, offline);
    return this.page(userId, name)!;
  }

  /** A page goes with its data. */
  remove(userId: string, name: string): boolean {
    if (!SHARE_NAME.test(name)) return false;
    const existed = this.disk.remove(userId, name);
    const hadData = (this.data?.tables(userId, name).length ?? 0) > 0;
    this.data?.dropPage(userId, name);
    return existed || hadData;
  }

  /** The published files of a page, to work on it again in the sandbox (`pa-share pull`). */
  files(userId: string, name: string): ShareFile[] | null {
    return this.disk.files(userId, name);
  }

  // ----------------------------------------------------------------- tables

  /** One request to a page's data, after the caller is known (see `tables.ts`). */
  dataRequest(
    userId: string,
    page: string,
    rest: string[],
    method: string,
    query: URLSearchParams,
    body: Record<string, unknown>,
    caller: Caller,
  ): { status: number; body?: unknown } {
    return dataRequest(this.data, userId, page, rest, method, query, body, caller);
  }

  // ---------------------------------------------------------- collaborators

  /** Let someone else's agent maintain a page: a new collaborator token, and the invitation to hand over with it. */
  invite(
    userId: string,
    name: string,
    label: unknown,
  ): ReturnType<SharepageData["addCollaborator"]> & { api: string; invitation: string } {
    return invite(this, userId, name, label);
  }

  /** What a collaborator's agent is told about the page: its facts, its guide and how to work on it. */
  describe(userId: string, name: string, label: string): Record<string, unknown> | null {
    return describe(this, userId, name, label);
  }

  /** The instructions a collaborator's agent follows (models read English). */
  agentPrompt(userId: string, name: string, label: string): string {
    return agentPrompt(this, userId, name, label);
  }

  // ------------------------------------------------------------------- HTTP

  /**
   * The sandbox side: `/share/<userId>/pages[/<name>]` on the member gateway,
   * authorized by that runtime's share token only.
   */
  handleApi(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    return handleSandboxApi(this, req, res);
  }

  /** The public side: `/u/<username>/share/<name>/...` on the workspace origin, no session involved. */
  serve() {
    return servePublic(this);
  }
}
