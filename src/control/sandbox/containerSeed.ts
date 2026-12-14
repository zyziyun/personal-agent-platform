/**
 * What a sandbox start writes into the container besides the agent CLIs: the workspace's
 * AGENTS.md and Codex config, and each skill with its tool (documents, mail, sharepages,
 * widgets, graphics, market data, the knowledge base, photos). `SandboxContainer` keeps the
 * same methods and delegates here.
 */

import { WIDGET_RUNTIME_JS } from "../widgets/widgetRuntime.js";
import type { ContainerContext } from "./container.js";
import {
  CODEX_CONFIG_TOML,
  DOCUMENT_SKILL_DIR,
  DOCUMENT_SKILL_MD,
  MAIL_BINARIES,
  MAIL_INSTALL_SH,
  MAIL_RO_SH,
  MAIL_SETUP_PY,
  MAIL_SKILL_DIR,
  MAIL_SKILL_MD,
  MAIL_TOOL_DIR,
  SHARE_CLI_PY,
  SHARE_REFERENCES,
  SHARE_SKILL_DIR,
  LEGACY_SHARE_SKILL_DIR,
  SHARE_SKILL_MD,
  SHARE_TOOL_DIR,
  WIDGET_TOOL_DIR,
  WIDGET_SKILL_DIR,
  WIDGET_CLI_PY,
  WIDGET_SKILL_MD,
  GRAPHIC_RENDER_PY,
  GRAPHIC_SKILL_DIR,
  GRAPHIC_SKILL_MD,
  GRAPHIC_TOOL_DIR,
  MARKET_CLI_PY,
  MARKET_SKILL_DIR,
  MARKET_SKILL_MD,
  MARKET_TOOL_DIR,
  PHOTO_CLI_PY,
  PHOTO_REFERENCES,
  PHOTO_SKILL_DIR,
  TASK_KB_TOOL_DIR,
  TASK_KB_SKILL_DIR,
  TASK_KB_CLI_PY,
  taskKbSkillMd,
  PHOTO_SKILL_MD,
  PHOTO_TOOL_DIR,
  refreshWorkspaceAgents,
} from "./seed.js";
import { SHAREPAGE_SDK_JS } from "./sharepageSdk.js";
import { SHAREPAGE_STYLE_CSS } from "./sharepageStyle.js";

/**
 * Seed the persistent workspace with agent-facing instructions and register the
 * sandbox MCP server so the agent can drive the real browser, not only shells.
 * AGENTS.md keeps its managed block current on every start (the person's own
 * notes below it are kept); config.toml is created only when absent. The
 * separate system MCP isolation policy is enforced on every startup.
 */
export async function seedWorkspace(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const agents = async () => {
    const agentsPath = `${s.containerWorkspaceDir}/AGENTS.md`;
    const current = await box.execInSandbox(["cat", agentsPath], { timeoutMs: 15_000 });
    const existing = current.code === 0 ? current.stdout : null;
    const next = refreshWorkspaceAgents(existing);
    if (next !== existing) await box.writeFileInSandbox(agentsPath, next);
  };
  // The document skill is managed, not `onlyIfAbsent`: it must reach existing
  // sandboxes too, and it writes to exactly one skill directory per executor
  // (Codex skills and the Claude Code config directory) so no user skill or
  // instruction is ever touched. The directories are created first - `cat >`
  // cannot create a missing parent, so on a fresh sandbox the write would
  // otherwise fail and take the whole startup path down with it.
  const documentSkill = async () => {
    const skillDirs = [
      `${s.containerCodexHome}/${DOCUMENT_SKILL_DIR}`,
      `${cfg.claudeCode.configDir}/${DOCUMENT_SKILL_DIR}`,
    ];
    const mkdir = await box.execInSandbox(["mkdir", "-p", ...skillDirs], { timeoutMs: 15_000 });
    if (mkdir.code !== 0) {
      // A missing skill must never block the sandbox: the agent can still be
      // told about the tools through AGENTS.md.
      log.warn("could not create the sandbox document skill directory", {
        error: (mkdir.stderr || mkdir.stdout).trim().slice(0, 200),
      });
    } else {
      await Promise.all(skillDirs.map((dir) => box.writeFileInSandbox(`${dir}/SKILL.md`, DOCUMENT_SKILL_MD)));
    }
  };
  // Each part writes its own files: run together, a start pays for one round of container calls, not eight.
  await Promise.all([
    agents(),
    box.writeFileInSandbox(`${s.containerCodexHome}/config.toml`, CODEX_CONFIG_TOML, { onlyIfAbsent: true }),
    documentSkill(),
    box.seedShare(),
    box.seedWidgets(),
    box.seedGraphic(),
    box.seedMarket(),
    box.seedPhoto(),
    box.seedMail(),
    box.seedTaskKb(),
    box.enforceCodexIsolation(),
  ]);
  // Pages published before covers existed (or whose cover failed) get one. Rendering takes a while on a
  // slow node, so it runs detached in the sandbox (one at a time, see the CLI) and this returns at once.
  if (cfg.share) {
    const cli = `${s.containerCodexHome}/${SHARE_TOOL_DIR}/pa-share.py`;
    void box
      .execInSandbox(
        ["bash", "-c", 'nohup python3 "$1" cover --missing >/tmp/pa-share-cover.log 2>&1 </dev/null &', "covers", cli],
        { timeoutMs: 15_000 },
      )
      .then((r) => {
        if (r.code !== 0)
          log.warn("sharepage covers not started", { error: (r.stderr || r.stdout).trim().slice(0, 200) });
      })
      .catch((err: unknown) => log.warn("sharepage covers not started", { error: String(err).slice(0, 200) }));
  }
}

/**
 * The mail skill for both executors, its scripts, and the pinned `himalaya`
 * and `ortie` binaries. The binaries are installed into the persistent tool
 * directory (downloaded once, checked against the pinned sha256) and linked
 * into /usr/local/bin, which a recreated container loses, so the link is
 * redone on every start. Like the other skills, a failure is logged and never
 * blocks the sandbox.
 */
export async function seedMail(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const toolDir = `${s.containerCodexHome}/${MAIL_TOOL_DIR}`;
  const skillDirs = [`${s.containerCodexHome}/${MAIL_SKILL_DIR}`, `${cfg.claudeCode.configDir}/${MAIL_SKILL_DIR}`];
  try {
    const mkdir = await box.execInSandbox(["mkdir", "-p", toolDir, ...skillDirs], { timeoutMs: 15_000 });
    if (mkdir.code !== 0) throw new Error((mkdir.stderr || mkdir.stdout).trim().slice(0, 200));
    await box.writeFileInSandbox(`${toolDir}/mail-ro`, MAIL_RO_SH);
    await box.writeFileInSandbox(`${toolDir}/setup_accounts.py`, MAIL_SETUP_PY);
    await box.execInSandbox(["chmod", "755", `${toolDir}/mail-ro`, `${toolDir}/setup_accounts.py`], {
      timeoutMs: 15_000,
    });
    for (const dir of skillDirs) await box.writeFileInSandbox(`${dir}/SKILL.md`, MAIL_SKILL_MD);
    const install = await box.execInSandbox(["sh", "-c", MAIL_INSTALL_SH, "mail-install", toolDir], {
      timeoutMs: 600_000,
    });
    if (install.code !== 0) throw new Error(`install: ${(install.stderr || install.stdout).trim().slice(0, 200)}`);
    const links = MAIL_BINARIES.map((b) => `ln -sfn ${toolDir}/bin/${b.name} /usr/local/bin/${b.name}`).join(" && ");
    const link = await box.execInSandbox(["sh", "-c", links], { user: "root", timeoutMs: 15_000 });
    if (link.code !== 0) throw new Error(`link: ${(link.stderr || link.stdout).trim().slice(0, 200)}`);
  } catch (err) {
    log.warn("could not seed the sandbox mail skill", { error: String(err).slice(0, 200) });
  }
}

/**
 * The sharepages skill for both executors (Codex skills and the Claude Code config
 * directory) plus the CLI, the browser SDK it copies into pages, and this runtime's
 * publish token. The skill's earlier name (pa-share) is removed so the executor
 * never sees both. Like the document skill, a failure is logged and never blocks the sandbox.
 */
export async function seedShare(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const share = cfg.share;
  if (!share) return;
  const toolDir = `${s.containerCodexHome}/${SHARE_TOOL_DIR}`;
  const skillDirs = [`${s.containerCodexHome}/${SHARE_SKILL_DIR}`, `${cfg.claudeCode.configDir}/${SHARE_SKILL_DIR}`];
  const legacy = [
    `${s.containerCodexHome}/${LEGACY_SHARE_SKILL_DIR}`,
    `${cfg.claudeCode.configDir}/${LEGACY_SHARE_SKILL_DIR}`,
  ];
  try {
    await box.execInSandbox(["rm", "-rf", ...legacy], { timeoutMs: 15_000 });
    const mkdir = await box.execInSandbox(["mkdir", "-p", toolDir, ...skillDirs.map((dir) => `${dir}/references`)], {
      timeoutMs: 15_000,
    });
    if (mkdir.code !== 0) throw new Error((mkdir.stderr || mkdir.stdout).trim().slice(0, 200));
    await box.writeFileInSandbox(`${toolDir}/pa-share.py`, SHARE_CLI_PY);
    await box.writeFileInSandbox(`${toolDir}/sharepage-sdk.js`, SHAREPAGE_SDK_JS);
    await box.writeFileInSandbox(`${toolDir}/sharepage-style.css`, SHAREPAGE_STYLE_CSS);
    await box.writeFileInSandbox(`${toolDir}/config.json`, JSON.stringify(share));
    await box.execInSandbox(["chmod", "600", `${toolDir}/config.json`], { timeoutMs: 15_000 });
    for (const dir of skillDirs) {
      await box.writeFileInSandbox(`${dir}/SKILL.md`, SHARE_SKILL_MD);
      for (const [name, text] of Object.entries(SHARE_REFERENCES))
        await box.writeFileInSandbox(`${dir}/references/${name}`, text);
    }
  } catch (err) {
    log.warn("could not seed the sandbox share skill", { error: String(err).slice(0, 200) });
  }
}

/**
 * The widgets skill for both executors plus its CLI, the runtime its previews use, and the
 * same publish token as sharepages (widgets travel the same channel). A failure is logged and
 * never blocks the sandbox.
 */
export async function seedWidgets(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const share = cfg.share;
  if (!share) return;
  const toolDir = `${s.containerCodexHome}/${WIDGET_TOOL_DIR}`;
  const skillDirs = [`${s.containerCodexHome}/${WIDGET_SKILL_DIR}`, `${cfg.claudeCode.configDir}/${WIDGET_SKILL_DIR}`];
  try {
    const mkdir = await box.execInSandbox(["mkdir", "-p", toolDir, ...skillDirs], { timeoutMs: 15_000 });
    if (mkdir.code !== 0) throw new Error((mkdir.stderr || mkdir.stdout).trim().slice(0, 200));
    await box.writeFileInSandbox(`${toolDir}/pa-widget.py`, WIDGET_CLI_PY);
    await box.writeFileInSandbox(`${toolDir}/widget-runtime.js`, WIDGET_RUNTIME_JS);
    await box.writeFileInSandbox(`${toolDir}/config.json`, JSON.stringify(share));
    await box.execInSandbox(["chmod", "600", `${toolDir}/config.json`], { timeoutMs: 15_000 });
    for (const dir of skillDirs) await box.writeFileInSandbox(`${dir}/SKILL.md`, WIDGET_SKILL_MD);
  } catch (err) {
    log.warn("could not seed the sandbox widgets skill", { error: String(err).slice(0, 200) });
  }
}

/**
 * The HTML-to-PNG skill for both executors plus its renderer. Like the share
 * skill, a failure is logged and never blocks the sandbox.
 */
export async function seedGraphic(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const toolDir = `${s.containerCodexHome}/${GRAPHIC_TOOL_DIR}`;
  const skillDirs = [
    `${s.containerCodexHome}/${GRAPHIC_SKILL_DIR}`,
    `${cfg.claudeCode.configDir}/${GRAPHIC_SKILL_DIR}`,
  ];
  try {
    const mkdir = await box.execInSandbox(["mkdir", "-p", toolDir, ...skillDirs], { timeoutMs: 15_000 });
    if (mkdir.code !== 0) throw new Error((mkdir.stderr || mkdir.stdout).trim().slice(0, 200));
    await box.writeFileInSandbox(`${toolDir}/pa-render.py`, GRAPHIC_RENDER_PY);
    for (const dir of skillDirs) await box.writeFileInSandbox(`${dir}/SKILL.md`, GRAPHIC_SKILL_MD);
  } catch (err) {
    log.warn("could not seed the sandbox graphic skill", { error: String(err).slice(0, 200) });
  }
}

/**
 * The market data skill for both executors plus its CLI. The CLI installs its
 * libraries on first use, so nothing here waits on the network. Like the
 * graphic skill, a failure is logged and never blocks the sandbox.
 */
export async function seedMarket(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const toolDir = `${s.containerCodexHome}/${MARKET_TOOL_DIR}`;
  const skillDirs = [`${s.containerCodexHome}/${MARKET_SKILL_DIR}`, `${cfg.claudeCode.configDir}/${MARKET_SKILL_DIR}`];
  try {
    const mkdir = await box.execInSandbox(["mkdir", "-p", toolDir, ...skillDirs], { timeoutMs: 15_000 });
    if (mkdir.code !== 0) throw new Error((mkdir.stderr || mkdir.stdout).trim().slice(0, 200));
    await box.writeFileInSandbox(`${toolDir}/pa-market.py`, MARKET_CLI_PY);
    for (const dir of skillDirs) await box.writeFileInSandbox(`${dir}/SKILL.md`, MARKET_SKILL_MD);
  } catch (err) {
    log.warn("could not seed the sandbox market skill", { error: String(err).slice(0, 200) });
  }
}

/**
 * Install the market skill's pinned libraries before anyone asks: a new or
 * recreated sandbox takes about a minute, one that has them a stamp read.
 * Returns whether this call installed them.
 */
export async function ensureMarketLibraries(ctx: ContainerContext): Promise<boolean> {
  const { box, cfg } = ctx;
  const cli = `${cfg.sandbox.containerCodexHome}/${MARKET_TOOL_DIR}/pa-market.py`;
  const res = await box.execInSandbox(["python3", cli, "setup"], { timeoutMs: 900_000 });
  if (res.code !== 0) throw new Error((res.stdout || res.stderr).trim().slice(-300));
  return (JSON.parse(res.stdout) as { installed?: boolean }).installed === true;
}

/** The personal knowledge base's skill for both executors and its CLI, with this runtime's read-and-propose URL. */
export async function seedTaskKb(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  if (!cfg.taskKb) return;
  const s = cfg.sandbox;
  const toolDir = `${s.containerCodexHome}/${TASK_KB_TOOL_DIR}`;
  const skillDirs = [
    `${s.containerCodexHome}/${TASK_KB_SKILL_DIR}`,
    `${cfg.claudeCode.configDir}/${TASK_KB_SKILL_DIR}`,
  ];
  try {
    const mkdir = await box.execInSandbox(["mkdir", "-p", toolDir, ...skillDirs], { timeoutMs: 15_000 });
    if (mkdir.code !== 0) throw new Error((mkdir.stderr || mkdir.stdout).trim().slice(0, 200));
    await box.writeFileInSandbox(`${toolDir}/pa-kb.py`, TASK_KB_CLI_PY);
    await box.writeFileInSandbox(`${toolDir}/config.json`, JSON.stringify({ url: cfg.taskKb.url }));
    for (const dir of skillDirs) await box.writeFileInSandbox(`${dir}/SKILL.md`, taskKbSkillMd(`${toolDir}/pa-kb.py`));
  } catch (err) {
    log.warn("could not seed the sandbox knowledge-base skill", { error: String(err).slice(0, 200) });
  }
}

/**
 * The photo retouching skill (SKILL.md and its references/) for both executors plus its CLI. Like the market skill, its libraries are
 * installed in the background (ensurePhotoLibraries), never on the start path, and a failure is logged.
 */
export async function seedPhoto(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const toolDir = `${s.containerCodexHome}/${PHOTO_TOOL_DIR}`;
  const skillDirs = [`${s.containerCodexHome}/${PHOTO_SKILL_DIR}`, `${cfg.claudeCode.configDir}/${PHOTO_SKILL_DIR}`];
  try {
    const mkdir = await box.execInSandbox(["mkdir", "-p", toolDir, ...skillDirs.map((dir) => `${dir}/references`)], {
      timeoutMs: 15_000,
    });
    if (mkdir.code !== 0) throw new Error((mkdir.stderr || mkdir.stdout).trim().slice(0, 200));
    await box.writeFileInSandbox(`${toolDir}/pa-photo.py`, PHOTO_CLI_PY);
    for (const dir of skillDirs) {
      await box.writeFileInSandbox(`${dir}/SKILL.md`, PHOTO_SKILL_MD);
      for (const [name, text] of Object.entries(PHOTO_REFERENCES))
        await box.writeFileInSandbox(`${dir}/references/${name}`, text);
    }
  } catch (err) {
    log.warn("could not seed the sandbox photo skill", { error: String(err).slice(0, 200) });
  }
}

/**
 * Install the photo skill's pinned libraries and models before anyone asks (a minute or two on a new
 * sandbox, a stamp read after). Returns whether this call installed them.
 */
export async function ensurePhotoLibraries(ctx: ContainerContext): Promise<boolean> {
  const { box, cfg } = ctx;
  const cli = `${cfg.sandbox.containerCodexHome}/${PHOTO_TOOL_DIR}/pa-photo.py`;
  const res = await box.execInSandbox(["python3", cli, "setup"], { timeoutMs: 1_800_000 });
  if (res.code !== 0) throw new Error((res.stdout || res.stderr).trim().slice(-300));
  return (JSON.parse(res.stdout) as { installed?: boolean }).installed === true;
}
