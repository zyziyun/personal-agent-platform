import { createHash } from "node:crypto";
import type { Db } from "../../db.js";
import type { SharePage } from "../../share/share.js";
import type { Widget } from "../../widgets/widgets.js";
import { formatWhen } from "../schedules.js";
import { kbBrief } from "../../taskKb/read.js";
import type { EnvInfo } from "../../envs/catalog.js";
import { envBrief } from "../../envs/policy.js";
import { TaskRow, WIDGETS_SHOWN, SHAREPAGES_SHOWN } from "./shared.js";
import type { TaskStore } from "./store.js";

/**
 * What an executor prompt tells about the account beyond the task itself: knowledge
 * base matches, sharepages, widgets and execution environments. Each source is set
 * from where it lives (index.ts, tenants.ts); none of it is the task service's own.
 */
export class ExecutorBriefs {
  private libraries: ((userId: string) => Array<{ db: Db; id: string; name: string }>) | null = null;
  private sharepages: ((userId: string) => SharePage[]) | null = null;
  private envs: ((ownerId: string) => EnvInfo[]) | null = null;
  private widgets: ((userId: string) => Widget[]) | null = null;
  constructor(private readonly store: TaskStore) {}
  /** The personal knowledge base's best matches, then each shared library's, under its name. */
  knowledgeBrief(userId: string, query: string): { text: string; version: string } | null {
    const parts: string[] = [];
    const own = kbBrief(this.store.db, userId, query);
    if (own) parts.push(own.text);
    let libraries: Array<{ db: Db; id: string; name: string }> = [];
    try {
      libraries = this.libraries?.(userId) ?? [];
    } catch {
      /* a library that cannot be read adds nothing */
    }
    for (const lib of libraries) {
      const brief = kbBrief(lib.db, lib.id, query, 400);
      if (brief) parts.push(`From the shared knowledge base "${lib.name}" (kept with other people):\n${brief.text}`);
    }
    if (!parts.length) return null;
    const text = parts.join("\n");
    return { text, version: createHash("sha256").update(text).digest("hex").slice(0, 8) };
  }
  /** The account's sharepages, so its executor knows what it already built and what their data holds. */
  setSharepages(list: ((userId: string) => SharePage[]) | null): void {
    this.sharepages = list;
  }
  /** The shared knowledge bases an account reads (docs/SHARED-KB.md), for the notes a task starts with. */
  setSharedLibraries(list: ((userId: string) => Array<{ db: Db; id: string; name: string }>) | null): void {
    this.libraries = list;
  }
  /** The account's sharepages for an execution prompt: the most recently active first, each with its tables. */
  sharepagesNote(row: TaskRow): string | null {
    let pages: SharePage[];
    try {
      pages = this.sharepages?.(this.store.ownerId(row)) ?? [];
    } catch {
      return null;
    }
    if (!pages.length) return null;
    const active = (p: SharePage) => Math.max(p.updatedAt, ...p.tables.map((t) => t.updatedAt));
    const when = (ts: number) => formatWhen(ts, this.store.cfg.browser.timezone);
    const shown = [...pages].sort((a, b) => active(b) - active(a)).slice(0, SHAREPAGES_SHOWN);
    const lines = shown.map(
      (p) =>
        `- ${p.name} "${p.title}" ${p.url} (published ${when(p.updatedAt)}${p.updatedBy ? ` by collaborator "${p.updatedBy}"` : ""}${p.restoredFrom ? `, restored from the version of ${when(p.restoredFrom)}` : ""}${p.collaborators ? `; ${p.collaborators} collaborator${p.collaborators > 1 ? "s" : ""}` : ""}${p.offlineAt ? `; OFFLINE since ${when(p.offlineAt)}: the user took it down in the console, so its link answers 404; publishing keeps it offline, and only the user can put it back online there` : ""})${
          p.tables.length
            ? `; tables: ${p.tables.map((t) => `${t.name} (${t.permission}, ${t.records} records${t.records ? `, last change ${when(t.updatedAt)}` : ""})`).join(", ")}`
            : "; no data tables"
        }`,
    );
    return [
      `The user's sharepages (web pages and mini apps published for them; ${pages.length} in all${pages.length > shown.length ? `, the ${shown.length} most recently active listed` : ""}). When this message is about one of them, work on that sharepage with the sharepages skill: read or change its data with its data commands, and to change the page, pull it, edit, and publish again under the same name so the link stays. The data reflects what visitors and the user did since; it is the user's, so do not delete or overwrite it unless asked. A page with collaborators is also changed by other people's agents: pull it before changing it:`,
      ...lines,
    ].join("\n");
  }
  /** The account's execution environments as they are now (EnvRegistry.snapshot), when the runtime runs with them (PA_EXEC_ENVS). */
  setEnvs(list: ((ownerId: string) => EnvInfo[]) | null): void {
    this.envs = list;
  }
  /** What is online now and the device the user typed on (docs/EXEC-ENVS.md); none for a gadget, or with the environments off. */
  envBriefFor(row: TaskRow): string | null {
    if (!this.envs || !this.store.cfg.env) return null;
    return envBrief(this.envs(this.store.ownerId(row)), row.schedule_id ? null : row.client_platform) || null;
  }
  /** The account's widgets, so its executor reuses and improves them instead of building another. */
  setWidgets(list: ((userId: string) => Widget[]) | null): void {
    this.widgets = list;
  }
  widgetsNote(row: TaskRow): string | null {
    if (!this.widgets) return null;
    let widgets: Widget[];
    try {
      widgets = this.widgets(this.store.ownerId(row));
    } catch {
      return null;
    }
    const intro =
      "Widgets: when content would read better as an interactive or visual component than as text (a board, timeline, comparison, tracker, calculator, live view), show it with a widget block in your reply; the widgets skill says how to build, publish and embed one.";
    if (!widgets.length) return intro;
    const shown = widgets.slice(0, WIDGETS_SHOWN);
    return [
      `${intro} The user's widgets (${widgets.length}${widgets.length > shown.length ? `, the ${shown.length} most recently changed listed` : ""}); reuse or improve one that fits before building a new one:`,
      ...shown.map((w) => `- ${w.name} "${w.title}": ${w.description.replace(/\s+/g, " ").slice(0, 300)}`),
    ].join("\n");
  }
}
