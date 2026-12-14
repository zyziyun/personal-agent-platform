import type { IppCollection, IppResponse } from "./ipp.js";

/** The papers a printer has loaded and the one a job prints on, from the IPP media attributes. */

/** A refusal the printer tools report to the model as it is: nothing was printed. */
export class PrintError extends Error {}

export const DPI = 300;
/** High quality draws sheets up to 5x7 at 600 dpi; larger ones stay at 300 so a page still converts and sends in time. */
export const FINE_DPI = 600;
export const FINE_MAX_WIDTH = 12700;
export const QUALITIES = { normal: 4, high: 5 } as const;
export type Quality = keyof typeof QUALITIES;
/** Paper sizes people name, with their PWG media name and size in hundredths of a millimetre. */
export const SIZES: Array<{ media: string; label: string; x: number; y: number }> = [
  { media: "na_letter_8.5x11in", label: "Letter", x: 21590, y: 27940 },
  { media: "iso_a4_210x297mm", label: "A4", x: 21000, y: 29700 },
  { media: "na_legal_8.5x14in", label: "Legal", x: 21590, y: 35560 },
  { media: "na_index-4x6_4x6in", label: "4x6", x: 10160, y: 15240 },
  { media: "na_5x7_5x7in", label: "5x7", x: 12700, y: 17780 },
  { media: "na_govt-letter_8x10in", label: "8x10", x: 20320, y: 25400 },
  { media: "oe_photo-l_3.5x5in", label: "3.5x5", x: 8890, y: 12700 },
  { media: "iso_a6_105x148mm", label: "A6", x: 10500, y: 14800 },
];
export const LETTER = SIZES[0]!;

/** One paper the printer has loaded; `type` and `source` only when the printer says which tray holds what. */
export interface Paper {
  media: string;
  label: string;
  x: number;
  y: number;
  type?: string;
  source?: string;
  /** The printer offers this paper with no margins. */
  borderless?: boolean;
}

export const MARGINS = ["media-top-margin", "media-bottom-margin", "media-left-margin", "media-right-margin"] as const;

export const pixels = (hundredthsMm: number, dpi: number) => Math.round((hundredthsMm / 2540) * dpi);
export const isPhoto = (p: Paper) => !!p.type?.startsWith("photographic");
export const isPlain = (p: Paper) => !p.type || p.type.startsWith("stationery");
export const kindOf = (type: string) =>
  type.startsWith("stationery") ? "plain paper" : type.startsWith("photographic") ? "photo paper" : type;
export const describe = (p: Paper) =>
  `${p.label}${p.type ? ` (${[kindOf(p.type), p.source ? `${p.source} tray` : "", p.borderless ? "borderless available" : ""].filter(Boolean).join(", ")})` : ""}`;

export function sized(x: number, y: number): Pick<Paper, "media" | "label" | "x" | "y"> {
  return (
    SIZES.find((s) => s.x === x && s.y === y) ?? {
      media: `custom_${x / 100}x${y / 100}mm`,
      label: `${x / 100}x${y / 100}mm`,
      x,
      y,
    }
  );
}

/** The papers loaded now: one per size and tray, in the printer's order. */
export function loadedPapers(res: Pick<IppResponse, "attrs" | "collections">): Paper[] {
  const papers: Paper[] = [];
  const add = (p: Paper) => {
    const same = papers.find((o) => o.x === p.x && o.y === p.y && o.source === p.source);
    if (!same) papers.push(p);
    else if (p.borderless) same.borderless = true;
  };
  for (const col of res.collections["media-col-ready"] ?? []) {
    const size = col["media-size"] as IppCollection | undefined;
    const x = Number(size?.["x-dimension"]);
    const y = Number(size?.["y-dimension"]);
    if (!(x > 0 && y > 0)) continue;
    add({
      ...sized(x, y),
      ...(typeof col["media-type"] === "string" ? { type: col["media-type"] } : {}),
      ...(typeof col["media-source"] === "string" ? { source: col["media-source"] } : {}),
      ...(MARGINS.every((m) => col[m] === 0) ? { borderless: true } : {}),
    });
  }
  if (papers.length) return papers;
  for (const name of (res.attrs["media-ready"] ?? []).map(String)) {
    const known = SIZES.find((s) => s.media === name);
    const m = /_(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(in|mm)$/.exec(name);
    const unit = m?.[3] === "in" ? 2540 : 100;
    if (known) add({ ...known });
    else if (m)
      add({ media: name, label: name, x: Math.round(Number(m[1]) * unit), y: Math.round(Number(m[2]) * unit) });
  }
  return papers;
}

export const paperKey = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\s"”″]/g, "")
    .replace(/[×*]/g, "x")
    .replace(/(in|inch|inches)$/, "");

/** The paper for one job: the one asked for, or plain document paper when none is named. */
export function choosePaper(papers: Paper[], wanted: string): Paper {
  const loaded = papers.map(describe).join(", ");
  if (wanted) {
    const key = paperKey(wanted);
    const found = papers.find((p) => paperKey(p.label) === key || p.media === wanted);
    if (!found)
      throw new PrintError(
        `${wanted} paper is not loaded; nothing was printed. Loaded now: ${loaded || "unknown"}. Ask the user to load it (and set its size on the printer), or print on a loaded paper.`,
      );
    return found;
  }
  // A printer that does not say what is loaded gets Letter, its usual default.
  if (!papers.length) return { ...LETTER };
  const plain = papers.find(isPlain);
  if (!plain)
    throw new PrintError(
      `No plain paper is loaded (loaded now: ${loaded}); nothing was printed. Pass paper to print on what is loaded, or ask the user to load plain paper.`,
    );
  return plain;
}
