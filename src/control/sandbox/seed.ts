import { createHash } from "node:crypto";
import { seedAsset, seedAssetDir } from "./assets.js";

/**
 * Content seeded into the sandbox so the main agent knows which native tools
 * live inside its own box. The long texts are files under ./assets; every
 * command they name was verified against
 * `aio <command> --help` inside the pinned image (aio CLI 0.3.14).
 *
 * Nothing here grants a Mac (host) capability: the sandbox has no access to the
 * host filesystem, host secrets or host tools. Ordinary outbound network access
 * from inside the sandbox is unaffected.
 */

/** The sandbox AGENTS.md is two parts: this managed block, rewritten on every sandbox start, and the person's own notes below it. */
export const WORKSPACE_AGENTS_BEGIN =
  "<!-- PA-MANAGED:BEGIN 本段由 Personal Agent 管理，每次启动沙箱都会更新；你自己的约定写在下面「我的补充」里 -->"; // i18n-exempt: marker existing sandbox AGENTS.md files are matched by
export const WORKSPACE_AGENTS_END = "<!-- PA-MANAGED:END -->";

const WORKSPACE_AGENTS_MANAGED = seedAsset("workspace/AGENTS.md");

const WORKSPACE_AGENTS_BLOCK = `${WORKSPACE_AGENTS_BEGIN}\n${WORKSPACE_AGENTS_MANAGED}\n${WORKSPACE_AGENTS_END}`;
const WORKSPACE_AGENTS_NOTES = "## 我的补充\n\n这里写你自己的约定，系统不会改动这一段。\n"; // i18n-exempt: the notes section the marker above names, kept as existing files have it

/** A new sandbox's AGENTS.md. */
export const WORKSPACE_AGENTS_MD = `${WORKSPACE_AGENTS_BLOCK}\n\n${WORKSPACE_AGENTS_NOTES}`;

/**
 * sha256 of every template a sandbox was once seeded with (before the managed
 * block existed). A file still byte-identical to one of them was never edited,
 * so it is replaced whole.
 */
const PRISTINE_WORKSPACE_AGENTS = new Set([
  "14f158347807549b19875ea363535489eb80d361a0b80b4670a76b20c6a346e4",
  "7a2d883956ecaee4cfb08bb090b44de56aa5751c4da1eb8b25b2d5c1d19f0af9",
  "c50830b0faacd5025db3c2e9dcb958eeff5811128d954e4992b8bd9088c54442",
  "2ab13e32ac7c68603961cc30b4c5c02049a32bf7188b9032941752c12593c757",
  "a9ae674b2048b49cd483a0a2ee8da54b725ff878cdb188df86954f8feab44cf2",
  "c9a0551228a3f9dfadf5ac10e8022ac1743e3a826874d8f22a0e253a862701e5",
  "8080e8de0324171b9caf57e1b0d2cd8cfe74f9abfb5944505075e89bd896ba62",
  "6e6119e614ea0def7c449ddc63004904057fb3fb539e084b3fe17809268fc580",
]);

/**
 * The sandbox AGENTS.md to write on start, given the one there now (null when
 * absent). The managed block is always current; nothing the person or agent
 * wrote is lost: an edited file from before the block existed is kept below it,
 * marked as older so the managed block wins where they disagree.
 */
export function refreshWorkspaceAgents(existing: string | null): string {
  if (existing === null || PRISTINE_WORKSPACE_AGENTS.has(createHash("sha256").update(existing).digest("hex")))
    return WORKSPACE_AGENTS_MD;
  const begin = existing.indexOf(WORKSPACE_AGENTS_BEGIN);
  const end = existing.indexOf(WORKSPACE_AGENTS_END);
  if (begin >= 0 && end > begin)
    return existing.slice(0, begin) + WORKSPACE_AGENTS_BLOCK + existing.slice(end + WORKSPACE_AGENTS_END.length);
  return `${WORKSPACE_AGENTS_BLOCK}\n\n## 我的补充\n\nBelow is the earlier content, kept as is; where it conflicts with the system notes above (for example browser usage or output directories), the notes above take precedence.\n\n${existing.trimEnd()}\n`; // i18n-exempt: the notes heading the marker above names
}

/**
 * Sandbox document skill. Written into both executors' skill directories (Codex
 * skills and the Claude Code config directory) so new and existing sandboxes can
 * discover the document tools.
 * It is self-contained: it names the actual in-container CLI and libraries and
 * never refers to a host tool, a host skill package, or a network service.
 *
 * The file is managed (not `onlyIfAbsent`) so a tool-path change actually
 * reaches existing sandboxes; it never touches any other skill.
 */
export const DOCUMENT_SKILL_DIR = "skills/pa-documents";
export const DOCUMENT_SKILL_MD = seedAsset("skills/pa-documents/SKILL.md");

export const CODEX_CONFIG_TOML = seedAsset("codex/config.toml");

// System policy applies to both existing and newly created sandboxes, including
// CLI sessions started from their terminal. Keep personal account connectors out
// even when project/user config or a CLI override attempts to enable them.
export const CODEX_ISOLATION_MARKER = "# Managed by personal-agent: sandbox MCP isolation";
export const CODEX_REQUIREMENTS_TOML = `${CODEX_ISOLATION_MARKER}
[features]
apps = false
plugins = false
remote_plugin = false

[mcp_servers.pa_browser.identity]
url = "http://127.0.0.1:8080/mcp"

[mcp_servers.pa_tabs.identity]
url = "http://127.0.0.1:8190/mcp"
`;

/**
 * The policy for one runtime: the sandbox's own servers, plus the gateway tools this
 * account was given (Codex disables a thread's MCP server whose exact URL is not listed).
 */
export function codexRequirementsToml(cfg: {
  decision?: { url: string };
  schedule?: { url: string };
  history?: { url: string };
  taskKb?: { url: string };
  image?: { url: string };
  tts?: { url: string };
  kb?: { url: string };
  ha?: { url: string };
  printer?: { url: string };
  ops?: { url: string };
  macNative?: { url: string };
  ios?: { url: string };
  env?: { url: string };
}): string {
  const gateway = (
    [
      ["pa_decision", cfg.decision],
      ["pa_schedule", cfg.schedule],
      ["pa_task_kb", cfg.taskKb],
      ["pa_image", cfg.image],
      ["pa_tts", cfg.tts],
      ["pa_kb", cfg.kb],
      ["pa_ha", cfg.ha],
      ["pa_printer", cfg.printer],
      ["pa_ops", cfg.ops],
      ["pa_mac_native", cfg.macNative],
      ["pa_ios", cfg.ios],
      ["pa_env", cfg.env],
    ] as const
  )
    .filter(([, server]) => server)
    .map(([name, server]) => `\n[mcp_servers.${name}.identity]\nurl = ${JSON.stringify(server!.url)}\n`);
  return CODEX_REQUIREMENTS_TOML + gateway.join("");
}

export const CODEX_ISOLATION_OVERRIDES = [
  "-c",
  "features.apps=false",
  "-c",
  "features.plugins=false",
  "-c",
  "features.remote_plugin=false",
  "-c",
  "apps._default.enabled=false",
];

/**
 * User-level CLAUDE.md for the Claude Code harness. It reads the workspace rules
 * Codex reads natively, and the same long-term memory Codex keeps: switching
 * executor must not make the assistant forget earlier work. Codex owns that
 * directory (it rebuilds it from its sessions), so Claude Code only reads it.
 */
export function claudeCodeUserMemory(workspaceDir: string, codexHome: string): string {
  const memories = `${codexHome}/memories`;
  return `@${workspaceDir}/AGENTS.md

# Long-term memory (shared with the Codex executor)

Below is the overview of the long-term memory accumulated so far (including work done on the Codex executor):

@${memories}/memory_summary.md

- When the user asks about things done in the past, earlier arrangements or preferences, check these memories first; do not just say there is no record.
- When you need details, find the matching task group in \`${memories}/MEMORY.md\` by keyword, then read the \`${memories}/rollout_summaries/\` summaries it lists; files produced by tasks are under \`${workspaceDir}/tasks/\`.
- Memories may be out of date: re-verify information that changes over time, such as prices, traffic, weather and opening hours, before using it.
- This directory is maintained automatically by Codex and is read-only; do not modify it.
`;
}

/**
 * Sharepages (public share pages with data of their own). The CLI, the browser SDK
 * and the skill are managed like the document skill; the per-runtime config holding
 * the share token is written beside the CLI only when the control plane provisioned
 * sharing. The skill was called pa-share before pages had data; its old directory
 * is removed when the new one is seeded.
 */
export const SHARE_TOOL_DIR = "tools/pa-share";
export const SHARE_SKILL_DIR = "skills/sharepages";
export const LEGACY_SHARE_SKILL_DIR = "skills/pa-share";
export const SHARE_CLI_PY = seedAsset("tools/pa-share/pa-share.py");

export const SHARE_SKILL_MD = seedAsset("skills/sharepages/SKILL.md");

/**
 * The sharepages skill's reference files (references/<name> next to its SKILL.md), read for one kind of page so the skill
 * itself stays short. games.md: a member's management game came out as a dashboard (tabs, stat tiles, a "next turn"
 * button under a picture); it holds what web game makers do instead (full-screen play field, fixed-step loop, pointer
 * input, feedback on every action, playing it before handing it over).
 */
export const SHARE_REFERENCES: Record<string, string> = seedAssetDir("skills/sharepages/references");

/**
 * Text and layout images (tables, plans, schedules): built as HTML and rendered
 * to PNG with the sandbox's headless Chromium, so editing one never degrades it.
 * image_generate redraws every pixel, and a meal plan edited that way a dozen
 * times came out blurred with garbled characters. Managed like the share skill;
 * the renderer has no dependencies beyond the browser already in the sandbox.
 */
export const GRAPHIC_TOOL_DIR = "tools/pa-graphic";
export const GRAPHIC_SKILL_DIR = "skills/pa-graphic";
export const GRAPHIC_RENDER_PY = seedAsset("tools/pa-graphic/pa-render.py");

export const GRAPHIC_SKILL_MD = seedAsset("skills/pa-graphic/SKILL.md");

/**
 * Market data (A-shares, Hong Kong, US and other markets) from free public
 * sources: Sina for search and A-share quotes with the standard library only,
 * akshare and yfinance (pinned) for the rest, in the CLI's own venv in the
 * persistent tool directory. The control plane runs its `setup` in the
 * background after every start (one stamp read once installed), so a new
 * sandbox has them before the first question and no start waits on pip.
 * Managed like the graphic skill.
 */
export const MARKET_TOOL_DIR = "tools/pa-market";
export const MARKET_SKILL_DIR = "skills/pa-market";
export const MARKET_CLI_PY = seedAsset("tools/pa-market/pa-market.py");

export const MARKET_SKILL_MD = seedAsset("skills/pa-market/SKILL.md");

/**
 * Photo retouching: real photos of people are retouched from the original and never redrawn. retouch changes
 * light and color the same way for every pixel and, when asked, cleans up or replaces only the background around
 * the people, who are cut out of the original (rembg's human model) and put back pixel for pixel; check measures
 * each face against the original before delivery. Pinned libraries live in the CLI's own venv in the persistent
 * tool directory, installed in the background after every start like the market skill. Managed like it.
 */
export const PHOTO_TOOL_DIR = "tools/pa-photo";
export const PHOTO_SKILL_DIR = "skills/pa-photo";
export const PHOTO_CLI_PY = seedAsset("tools/pa-photo/pa-photo.py");

export const PHOTO_SKILL_MD = seedAsset("skills/pa-photo/SKILL.md");

/**
 * The photo skill's reference files (references/<name> next to its SKILL.md): what SKILL.md links to for one kind of
 * photo or problem, so the skill itself stays short. Model-facing, English; first written from the owner's own notes
 * of 2026-10-29, checked against the bundled LightCraft and extended from published tutorials and official ID rules.
 */
export const PHOTO_REFERENCES: Record<string, string> = seedAssetDir("skills/pa-photo/references");

/**
 * Mail: the Himalaya CLI plus Ortie for OAuth tokens, both static musl builds
 * pinned by version and per-architecture sha256. They live in the Codex volume
 * so a recreated container keeps them, and are linked into /usr/local/bin so
 * `himalaya` (and the `ortie` token command its config calls) is on PATH.
 */
export const MAIL_SKILL_DIR = "skills/himalaya-email";
export const MAIL_TOOL_DIR = "tools/himalaya-email";
export const MAIL_BINARIES = [
  {
    name: "himalaya",
    version: "2.2.1",
    sha256: {
      x86_64: "5c5ba2724c162f82d0a0c71b6c03224ed44f8bef7b14ace5da0635d3af2665a0",
      aarch64: "1dc21c3dd6d948929e22e5cae49b9d0b3b30ff88fafd4493fd4460c6252e9d90",
    },
  },
  {
    name: "ortie",
    version: "2.3.0",
    sha256: {
      x86_64: "1b421f28cb2bc7e6acfe964df548d568ddbab359bc791c43e5c4f7b091910f10",
      aarch64: "f12484164629fe6fc3f8c59a1989e48f1d05b97ecbffe7c2bb3ee33eba20934e",
    },
  },
] as const;

/** Installs any pinned binary that is missing or at another version into `$1/bin`; run as the sandbox user. */
export const MAIL_INSTALL_SH = `set -eu
bin="$1/bin"
arch=$(uname -m)
mkdir -p "$bin"
${MAIL_BINARIES.map(
  (b) => `if [ "$("$bin/${b.name}" --version 2>/dev/null | head -1 | cut -d' ' -f2)" != "v${b.version}" ]; then
  case "$arch" in x86_64) sha=${b.sha256.x86_64} ;; aarch64) sha=${b.sha256.aarch64} ;; *) echo "unsupported architecture $arch" >&2; exit 2 ;; esac
  tmp=$(mktemp -d)
  curl -fsSL --retry 2 --max-time 240 -o "$tmp/a.tgz" "https://github.com/pimalaya/${b.name}/releases/download/v${b.version}/${b.name}.$arch-linux.tgz"
  echo "$sha  $tmp/a.tgz" | sha256sum -c --status -
  tar -xzf "$tmp/a.tgz" -C "$tmp" ${b.name}
  install -m 755 "$tmp/${b.name}" "$bin/${b.name}.new" && mv -f "$bin/${b.name}.new" "$bin/${b.name}"
  rm -rf "$tmp"
fi`,
).join("\n")}
`;

/** Read-only wrapper: only viewing commands pass, JSON by default. */
export const MAIL_RO_SH = seedAsset("tools/himalaya-email/mail-ro");

/**
 * Writes the Himalaya and Ortie configs for Gmail and Outlook.com over
 * IMAP/SMTP + XOAUTH2. The OAuth app (client id, and Google's client secret) is
 * deployment configuration, never part of this repository: it is read from
 * `oauth-clients.json` next to this script.
 */
export const MAIL_SETUP_PY = seedAsset("tools/himalaya-email/setup_accounts.py");

const MAIL_TOOLS = "/home/gem/.codex/tools/himalaya-email";

export const MAIL_SKILL_MD = seedAsset("skills/himalaya-email/SKILL.md", {
  MAIL_TOOLS,
  HIMALAYA_VERSION: MAIL_BINARIES[0].version,
  ORTIE_VERSION: MAIL_BINARIES[1].version,
});

/**
 * The personal knowledge base for whatever does not call MCP tools (terminals, scripts,
 * sub-agents): a small CLI on the same read-and-propose URL the executor has, and a skill
 * that says when to use it. Neither can write knowledge; only the control plane does.
 */
export const TASK_KB_TOOL_DIR = "tools/pa-kb";
export const TASK_KB_SKILL_DIR = "skills/pa-kb";
export const TASK_KB_CLI_PY = seedAsset("tools/pa-kb/pa-kb.py");

export function taskKbSkillMd(cliPath: string): string {
  return seedAsset("skills/pa-kb/SKILL.md", { cliPath });
}

/**
 * Widgets: components the executor builds for the main session (control widgets.ts). The CLI
 * publishes a folder through the member gateway with the share token; `preview` renders it with
 * its example data in the sandbox's headless Chromium, so the executor sees what it built.
 */
export const WIDGET_TOOL_DIR = "tools/pa-widget";
export const WIDGET_SKILL_DIR = "skills/widgets";
export const WIDGET_CLI_PY = seedAsset("tools/pa-widget/pa-widget.py");

export const WIDGET_SKILL_MD = seedAsset("skills/widgets/SKILL.md");
