import type { Request, Response, Router } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { readSecretFile } from "../../../common/secrets.js";
import { DailyLimitError } from "../../quota.js";
import { readFirmware } from "../../gadgetFirmware.js";
import { DictationError, DICTATION_MAX_CHARS } from "../../dictation.js";
import type { AppContext } from "../../context.js";
import { TurnConflictError } from "../../codex/manager.js";
import { getUser } from "../../auth/owner.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** The voice gadget on the desk: history, usage, firmware, dictation and messages. */
export function mountGadgetRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, db, log, dictation, kbReader } = scope;
  // The voice gadget (the desk device) speaks for one account with a bearer token
  // from cfg.gadgetTokenPath instead of a login; no cookies, so no CSRF to check.
  // `PA_GADGET_USER=<username>` in the same file names that account (its own
  // runtime, tasks and sandbox); without it the gadget speaks for the owner.
  /** The account the gadget speaks for: the one PA_GADGET_USER names, else the owner. */
  const gadgetUser = (): { id: string; username: string; role: string } | undefined => {
    const named = readSecretFile(cfg.gadgetTokenPath, "PA_GADGET_USER");
    if (named.ok)
      return db.prepare("SELECT id,username,role FROM owners WHERE username=?").get(named.value) as
        { id: string; username: string; role: string } | undefined;
    const owner = getUser(db, cfg.runtimeUserId ?? "owner_1");
    return owner?.role === "owner" ? owner : undefined;
  };
  /** The account the request's gadget token speaks for, or null after answering 401. */
  const gadgetCaller = (req: Request, res: Response): { id: string; username: string; role: string } | null => {
    const secret = readSecretFile(cfg.gadgetTokenPath, "PA_GADGET_TOKEN");
    const given = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    const digest = (s: string) => createHash("sha256").update(s).digest();
    const user = gadgetUser();
    if (!secret.ok || !given || !timingSafeEqual(digest(secret.value), digest(given)) || !user) {
      res.status(401).json({ error: "unauthenticated" });
      return null;
    }
    return user;
  };
  const gadgetAccount = async (
    req: Request,
    res: Response,
  ): Promise<{ userId: string; tasks: AppContext["tasks"] } | null> => {
    const user = gadgetCaller(req, res);
    if (!user) return null;
    if (user.role === "owner") return { userId: user.id, tasks: context.tasks };
    try {
      if (!context.runtimeForUser) throw new Error("no member runtimes");
      return { userId: user.id, tasks: (await context.runtimeForUser(user.id)).tasks };
    } catch {
      res.status(503).json({ error: "runtime_unavailable", message: t().http.common.runtimeUnavailable });
      return null;
    }
  };
  // The owner reads the gadget account's conversation here (owner-only, read-only).
  // `account` is null unless the gadget speaks for a member: the owner's own
  // gadget messages are already in the owner's main session.
  router.get(
    "/gadget/history",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const user = gadgetUser();
      const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 0, 0), 200);
      const before =
        typeof req.query.before === "string" && /^\d+$/.test(req.query.before) ? Number(req.query.before) : null;
      if (!user || user.role === "owner" || !context.runtimeForUser) {
        res.json({ account: null, messages: [], more: false });
        return;
      }
      try {
        const runtime = await context.runtimeForUser(user.id);
        res.json({ account: user.username, ...runtime.tasks.gadgetHistory(user.id, before, limit) });
      } catch {
        res
          .status(503)
          .json({ error: "runtime_unavailable", message: t().http.common.runtimeUnavailableFor(user.username) });
      }
    }),
  );
  // The gadget's usage page: the JSON at cfg.gadgetUsageUrl (Usage HUD's snapshot on the host), passed through as is.
  router.get(
    "/gadget/usage",
    requireKind("primary"),
    asyncHandler(async (req, res) => {
      if (!gadgetCaller(req, res)) return;
      res.setHeader("Cache-Control", "no-store");
      if (!cfg.gadgetUsageUrl) {
        res.status(404).json({ error: "not_configured" });
        return;
      }
      try {
        const backend = await fetch(cfg.gadgetUsageUrl, { signal: AbortSignal.timeout(5_000) });
        const text = await backend.text();
        if (!backend.ok || text.length > 64 * 1024) throw new Error(`backend ${backend.status}`);
        res.json(JSON.parse(text));
      } catch {
        res.status(502).json({ error: "usage_unavailable", message: t().http.tasks.gadgetUsageUnavailable });
      }
    }),
  );
  // Firmware updates over Wi-Fi: what is offered, then the image itself.
  router.get("/gadget/firmware", requireKind("primary"), (req, res) => {
    const caller = gadgetCaller(req, res);
    if (!caller) return;
    res.setHeader("Cache-Control", "no-store");
    const firmware = readFirmware(cfg.gadgetFirmwareDir);
    // The gadget says what it runs (`?running=<app ELF SHA-256>`): with no cable, the log is where to see it.
    const running =
      typeof req.query.running === "string" && /^[a-f0-9]{64}$/.test(req.query.running) ? req.query.running : null;
    // And its battery meter (percent, mV, seconds since unplugged, where it started, per mille of that with the screen off).
    const int = (name: string) =>
      typeof req.query[name] === "string" && /^-?\d{1,9}$/.test(req.query[name] as string)
        ? Number(req.query[name])
        : undefined;
    const battery =
      int("pct") === undefined
        ? null
        : {
            pct: int("pct"),
            mv: int("mv"),
            onBattery: int("on_battery") === 1,
            secs: int("secs"),
            fromPct: int("from_pct"),
            fromMv: int("from_mv"),
            screenOffPm: int("screen_off_pm"),
            // Where the time went: resting, really in light sleep, a core at full speed, and the power locks held longest.
            restingPm: int("resting_pm"),
            sleptPm: int("slept_pm"),
            sleeps: int("sleeps"),
            busyPm: int("busy_pm"),
            awake:
              typeof req.query.awake === "string" ? req.query.awake.replace(/[^\w .,%-]/g, "").slice(0, 64) : undefined,
          };
    // Free PSRAM now and its low-water mark since boot, in KB: long recordings are the big allocations.
    const memory = int("psram_kb") === undefined ? null : { psramKb: int("psram_kb"), psramMinKb: int("psram_min_kb") };
    log.info("gadget firmware check", {
      account: caller.username,
      running: running?.slice(0, 12) ?? null,
      offered: firmware?.elfSha256.slice(0, 12) ?? null,
      battery,
      memory,
    });
    if (!firmware) {
      res.status(404).json({ error: "no_firmware" });
      return;
    }
    const { file: _file, ...info } = firmware;
    res.json(info);
  });
  router.get("/gadget/firmware.bin", requireKind("primary"), (req, res) => {
    if (!gadgetCaller(req, res)) return;
    const firmware = readFirmware(cfg.gadgetFirmwareDir);
    if (!firmware) {
      res.status(404).json({ error: "no_firmware" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(firmware.size),
      "Cache-Control": "no-store",
    });
    const stream = fs.createReadStream(firmware.file).on("error", () => res.destroy());
    res.on("close", () => stream.destroy()); // an aborted download would otherwise keep the fd open
    stream.pipe(res);
  });
  // The dictation page: what the gadget heard, polished and typed at the cursor on the host Mac.
  router.post(
    "/gadget/dictation",
    requireKind("primary"),
    asyncHandler(async (req, res) => {
      const caller = gadgetCaller(req, res);
      if (!caller) return;
      if (!dictation.enabled) {
        res.status(404).json({ error: "not_configured" });
        return;
      }
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text || text.length > DICTATION_MAX_CHARS) {
        res.status(400).json({ error: "bad_request" });
        return;
      }
      // The gadget's side of the timing (seconds recorded, ms to upload and transcribe them, its previous send's round trip) and its free PSRAM.
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : undefined);
      const gadget = {
        audioS: num(req.body?.audioS),
        asrMs: num(req.body?.asrMs),
        prevSendMs: num(req.body?.prevSendMs),
        psramKb: num(req.body?.psramKb),
        psramMinKb: num(req.body?.psramMinKb),
      };
      const started = Date.now();
      const out = await dictation.polish(text, { names: kbReader(caller) });
      const polishMs = Date.now() - started;
      try {
        await dictation.type(out.text);
      } catch (err) {
        const code = err instanceof DictationError ? err.code : "bridge_unavailable";
        log.warn("gadget dictation not typed", { account: caller.username, code });
        res
          .status(code === "not_trusted" ? 409 : code === "not_configured" ? 404 : 502)
          .json({ error: code, text: out.text });
        return;
      }
      log.info("gadget dictation typed", {
        account: caller.username,
        chars: out.text.length,
        polished: out.polished,
        polishMs,
        typeMs: Date.now() - started - polishMs,
        ...gadget,
      });
      res.json({ text: out.text, polished: out.polished });
    }),
  );
  router.post(
    "/gadget/messages",
    requireKind("primary"),
    asyncHandler(async (req, res) => {
      const account = await gadgetAccount(req, res);
      if (!account) return;
      try {
        const b = req.body ?? {};
        if (typeof b.text !== "string" || typeof b.clientMessageId !== "string")
          throw new Error(t().http.tasks.badMessage);
        const row = account.tasks.submitGadget({
          userId: account.userId,
          text: b.text,
          clientMessageId: b.clientMessageId,
        });
        res.status(202).json(account.tasks.gadgetReply(row.id, account.userId));
      } catch (err) {
        if (err instanceof DailyLimitError) {
          res.status(429).json({ error: "daily_limit", message: err.message, resetsAt: err.resetsAt });
          return;
        }
        res.status(err instanceof TurnConflictError ? 409 : 400).json({
          error: "gadget_submit_failed",
          message: err instanceof Error ? err.message : t().http.tasks.sendFailed,
        });
      }
    }),
  );
  // `?wait=N` (at most 25 s) holds the answer back until the message is done or N
  // seconds pass, so the gadget hears of the answer at once without polling fast.
  router.get(
    "/gadget/messages/:id",
    requireKind("primary"),
    asyncHandler(async (req, res) => {
      const account = await gadgetAccount(req, res);
      if (!account) return;
      const read = () => account.tasks.gadgetReply(param(req, "id"), account.userId);
      let reply = read();
      const until = Date.now() + Math.min(Math.max(Number(req.query.wait) || 0, 0), 25) * 1000;
      while (reply && !reply.done && Date.now() < until && !res.writableEnded && !req.socket.destroyed) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        reply = read();
      }
      res.setHeader("Cache-Control", "no-store");
      if (!reply) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json(reply);
    }),
  );
}
