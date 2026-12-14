import type { HaCameras } from "../camera.js";
import { CameraError, MAX_FRAMES, formatLocal, parseLocal } from "./shared.js";
import { CARD_HINT, image, text, type ToolResult } from "./tools.js";

/** The MCP tools that only read through the cameras' public methods. */
export const toolHandlers = {
  async toolList(this: HaCameras, username: string): Promise<string> {
    const cameras = await this.list(username);
    if (!cameras.length) return "Home Assistant has no cameras.";
    const lines = await Promise.all(
      cameras.map(async (c) => {
        const can = [c.live ? "live video" : "snapshots only (no live video here)"];
        if (c.ptz) can.push("pan/tilt");
        if (c.recordings) {
          const pieces = await this.pieces(c.entity).catch(() => []);
          can.push(
            pieces.length
              ? `continuous recording ${formatLocal(pieces[0]!.start)} to ${formatLocal(pieces.at(-1)!.end)}`
              : "continuous recording (none yet)",
          );
        }
        if (c.events) {
          const events = await this.events(c.entity).catch(() => []);
          const last = events.at(-1);
          can.push(`${events.length} event clips${last ? `, latest ${formatLocal(last.at)} ${last.label}` : ""}`);
        }
        return `- ${c.entity} "${c.name}" (${c.state}): ${can.join("; ")}`;
      }),
    );
    return [`Cameras (now ${formatLocal(Date.now())}):`, ...lines, "", CARD_HINT].join("\n");
  },

  async toolSnapshot(this: HaCameras, args: Record<string, unknown>, username: string): Promise<ToolResult> {
    const camera = await this.camera(args.camera, username);
    const shot = await this.snapshot(camera.entity);
    return image(shot, `${camera.name} at ${formatLocal(Date.now())}`);
  },

  async toolPtz(this: HaCameras, args: Record<string, unknown>, username: string): Promise<ToolResult> {
    const camera = await this.camera(args.camera, username);
    const done = await this.ptz(camera.entity, args);
    // The picture after the motor stops (a tap turns for well under a second; a preset takes longer).
    await new Promise((r) => setTimeout(r, typeof args.preset === "string" && args.preset.trim() ? 4000 : 1500));
    const shot = await this.snapshot(camera.entity).catch(() => null);
    const note = `${camera.name} ${done}.`;
    return shot
      ? image(shot, `${note} The picture now (${formatLocal(Date.now())}):`)
      : text(`${note} The picture is not available right now.`);
  },

  async toolRecordings(this: HaCameras, args: Record<string, unknown>, username: string): Promise<string> {
    const camera = await this.camera(args.camera, username);
    if (!camera.recordings && !camera.events) return `${camera.name} has no recordings here.`;
    const now = Date.now();
    const to = args.to === undefined ? now : parseLocal(args.to);
    const from = args.from === undefined ? (to ?? now) - 24 * 3600_000 : parseLocal(args.from);
    if (from === null || to === null) throw new CameraError("from/to must be local times like 2026-10-13 20:30:00");
    if (to <= from) throw new CameraError("to must be after from");
    const out: string[] = [`${camera.name}, ${formatLocal(from)} to ${formatLocal(to)}:`];
    if (camera.recordings) {
      const pieces = await this.pieces(camera.entity);
      if (!pieces.length) out.push("Continuous recording: none yet.");
      else {
        out.push(
          `Continuous recording kept: ${formatLocal(pieces[0]!.start)} to ${formatLocal(pieces.at(-1)!.end)} (older pieces are deleted as space runs out).`,
        );
        const inRange = pieces.filter((p) => p.end > from && p.start < to);
        const gaps: string[] = [];
        let cursor = Math.max(from, pieces[0]!.start);
        for (const p of inRange) {
          if (p.start - cursor > 60_000) gaps.push(`${formatLocal(cursor)} to ${formatLocal(p.start)}`);
          cursor = Math.max(cursor, p.end);
        }
        if (Math.min(to, now) - cursor > 60_000)
          gaps.push(`${formatLocal(cursor)} to ${formatLocal(Math.min(to, now))}`);
        if (gaps.length)
          out.push(
            `Not recorded in this range: ${gaps.slice(0, 10).join("; ")}${gaps.length > 10 ? ` (+${gaps.length - 10} more)` : ""}.`,
          );
      }
    }
    if (camera.events) {
      const label = typeof args.label === "string" ? args.label.trim() : "";
      const events = (await this.events(camera.entity)).filter(
        (e) => e.at >= from && e.at <= to && (!label || e.label.includes(label)),
      );
      const counts = new Map<string, number>();
      for (const e of events) counts.set(e.label, (counts.get(e.label) ?? 0) + 1);
      out.push(
        events.length
          ? `Events: ${events.length} (${[...counts].map(([l, n]) => `${l} ${n}`).join(", ")})`
          : "Events: none.",
      );
      const shown = events.slice(-60);
      if (events.length > shown.length)
        out.push(`(the latest ${shown.length} shown; narrow the range for earlier ones)`);
      for (const e of shown) out.push(`- ${formatLocal(e.at)} ${e.label}`);
    }
    out.push(
      "",
      "Event times are when the detection fired; the clip and the continuous recording start a few seconds earlier.",
    );
    return out.join("\n");
  },

  async toolFrames(this: HaCameras, args: Record<string, unknown>, username: string): Promise<ToolResult> {
    const camera = await this.camera(args.camera, username);
    const at = parseLocal(args.at);
    if (at === null) throw new CameraError("at must be a local time like 2026-10-13 20:38:10");
    const count = args.count === undefined ? 1 : Number(args.count);
    const interval = args.interval_seconds === undefined ? 10 : Number(args.interval_seconds);
    if (!Number.isInteger(count) || count < 1 || count > MAX_FRAMES)
      throw new CameraError(`count must be an integer from 1 to ${MAX_FRAMES}`);
    if (!Number.isInteger(interval) || interval < 1 || interval > 600)
      throw new CameraError("interval_seconds must be an integer from 1 to 600");
    const content: ToolResult["content"] = [];
    const failed: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const t = at + i * interval * 1000;
      if (t > Date.now()) break;
      try {
        const bytes = await this.frame(camera.entity, t);
        content.push(
          { type: "text", text: `${camera.name} at ${formatLocal(t)}:` },
          { type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" },
        );
      } catch (err) {
        if (count === 1) throw err;
        failed.push(`${formatLocal(t)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!content.length) throw new CameraError(failed[0] ?? `No pictures: ${formatLocal(at)} is in the future`);
    if (failed.length) content.push({ type: "text", text: `Missing: ${failed.join("; ")}` });
    content.push({
      type: "text",
      text: `To let the user watch from there, put this card in your reply:\n\`\`\`camera\n{"camera": "${camera.entity}", "at": "${formatLocal(at)}"}\n\`\`\``,
    });
    return { content };
  },
};
