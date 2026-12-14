import { QUALITIES } from "./paper.js";

/** The printer's MCP tools as the executor sees them, with the limits their schemas state. */

export const MAX_COPIES = 20;
export const HISTORY_DEFAULT = 10;
export const HISTORY_MAX = 50;
export const SIDES = ["one-sided", "two-sided-long-edge", "two-sided-short-edge"] as const;
export type Sides = (typeof SIDES)[number];

export const TOOLS = [
  {
    name: "printer_status",
    description:
      "Check the current state of the home printer: whether it is idle, problems such as being out of paper or a paper jam, the ink level of each color, and the loaded paper.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "print_file",
    description:
      "Print a PDF or image (png/jpg/webp/gif/bmp/tiff) from the workspace on the home printer. Convert other formats to PDF first, then print. " +
      "PDFs print at their original size (shrunk if larger than the paper); images are scaled to fill the page inside a small margin, centered, or with borderless to cover the whole sheet. At most 50 pages at a time.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "The file to print: an absolute path in the workspace, e.g. /home/gem/workspace/tasks/<task id>/report.pdf",
        },
        pages: {
          type: "string",
          description: 'Print only these pages of the PDF, e.g. "1-3,5"; omit to print all pages',
        },
        copies: { type: "integer", minimum: 1, maximum: MAX_COPIES, description: "Number of copies, default 1" },
        sides: {
          type: "string",
          enum: SIDES,
          description:
            "One- or two-sided: one-sided (default); two-sided-long-edge flips on the long edge (ordinary portrait documents); two-sided-short-edge flips on the short edge",
        },
        color: { type: "boolean", description: "false prints in black and white (saves color ink); color by default" },
        paper: {
          type: "string",
          description:
            'The paper to print on, one of the papers printer_status lists as loaded, e.g. "Letter", "A4", "4x6". Omit for plain document paper; photo paper is used only when named here',
        },
        quality: {
          type: "string",
          enum: Object.keys(QUALITIES),
          description:
            "Print quality: high is the printer's finest mode (slower, more ink), for photos; normal for documents. Default: high on photo paper, normal otherwise",
        },
        borderless: {
          type: "boolean",
          description:
            'true prints to the very edge of the paper with no white border, on a paper printer_status lists as "borderless available": an image is enlarged to cover the whole sheet (its overhang is cropped), a PDF page keeps its size. Default false: a white margin all around',
        },
      },
      required: ["path"],
    },
  },
  {
    name: "print_history",
    description:
      "The home printer's recent jobs, newest first: when, the file, pages and copies, paper and settings, whether it was sent, refused or of unknown outcome, and the ink level of each color when the job started; with the ink levels now. " +
      "Use it to answer what was printed and how much ink printing has used. Jobs of other accounts appear without their file names.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: HISTORY_MAX,
          description: `How many jobs to list, default ${HISTORY_DEFAULT}`,
        },
      },
    },
  },
  {
    name: "ink_alert",
    description:
      "Have the system watch the home printer's ink and notify the user once any color falls to or below a level. The watching is done by the server itself, around the clock, at no usage cost: " +
      "use this whenever the user asks to be told or reminded when ink runs low, and never create a schedule for it. The user is notified once per color, and again after that cartridge was replaced and runs low again. Call it without arguments to see the current setting.",
    inputSchema: {
      type: "object",
      properties: {
        threshold: {
          type: "integer",
          minimum: 0,
          maximum: 99,
          description:
            "Notify at or below this percentage, 1 to 99; 0 turns the alert off; omit to only read the current setting",
        },
      },
    },
  },
];
