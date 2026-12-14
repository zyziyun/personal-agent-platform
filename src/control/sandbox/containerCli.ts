/**
 * The agent CLIs inside the sandbox: the pinned Codex and Claude Code installs, the managed
 * Codex MCP policy, and the argv and bridge the Codex app-server runs under.
 * `SandboxContainer` keeps the same methods and delegates here.
 */

import path from "node:path";
import { t } from "../i18n/index.js";
import { APP_SERVER_BRIDGE_JS, appServerBridgePaths } from "../codex/appServerBridge.js";
import type { ContainerContext } from "./container.js";
import {
  CODEX_ISOLATION_MARKER,
  CODEX_ISOLATION_OVERRIDES,
  claudeCodeUserMemory,
  codexRequirementsToml,
} from "./seed.js";

/** The first directory on the sandbox's login PATH, ahead of the image's own Codex. */
const CODEX_PATH_LINK = "/opt/gem/bin/codex";

/**
 * Version reported by `<codexBin> --version`, e.g. `codex-cli 0.156.1`.
 * Parsed and compared exactly: a substring check would accept `0.156.10` as
 * `0.156.1` and silently run the wrong binary.
 */
export function parseCodexVersion(output: string): string | null {
  const match = /codex-cli\s+(\S+)/.exec(output);
  return match ? match[1] : null;
}

/**
 * Ensure the pinned Codex CLI exists in the persistent volume.
 *
 * The sandbox image keeps its own (older) Codex on PATH; the agent must run the
 * versioned binary in the pa-codex volume instead. If it is
 * missing (fresh volume, container rebuild) or has the wrong version it is
 * installed once from npm. Failure is raised, never silently downgraded: a
 * stale binary would make the configured default model unusable.
 */
export async function ensureCodexCli(ctx: ContainerContext): Promise<{ version: string; installed: boolean }> {
  const { box, cfg, log } = ctx;
  const s = cfg.sandbox;
  const probe = await box.execInSandbox([s.codexBin, "--version"], { timeoutMs: 30_000 });
  const found = parseCodexVersion(probe.stdout);
  if (probe.code === 0 && found === s.codexVersion) {
    await linkCodexOnPath(ctx);
    return { version: found, installed: false };
  }

  log.warn("installing pinned sandbox codex cli", {
    wanted: s.codexVersion,
    found: found ?? (probe.stdout.trim() || probe.stderr.trim()),
    prefix: s.codexPrefix,
  });
  const install = await box.execInSandbox(
    ["npm", "install", "--prefix", s.codexPrefix, "--no-audit", "--no-fund", `@openai/codex@${s.codexVersion}`],
    { timeoutMs: 600_000 },
  );
  if (install.code !== 0) {
    throw new Error(t().sandbox.codexInstallFailed(s.codexVersion, install.stderr.trim() || install.stdout.trim()));
  }
  const verify = await box.execInSandbox([s.codexBin, "--version"], { timeoutMs: 30_000 });
  const installed = parseCodexVersion(verify.stdout);
  if (verify.code !== 0 || installed !== s.codexVersion) {
    throw new Error(
      t().sandbox.codexVerifyFailed(s.codexVersion, installed ?? (verify.stdout.trim() || verify.stderr.trim())),
    );
  }
  await linkCodexOnPath(ctx);
  return { version: s.codexVersion, installed: true };
}

/**
 * Make `codex` in the agent's shells the pinned binary too: /opt/gem/bin comes
 * first on the login PATH, ahead of the image's own older Codex, so asking the
 * sandbox for its Codex version reports the one that runs the agent. The link
 * lives in the container layer and is redone on every start; a failure is logged.
 */
async function linkCodexOnPath(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const link = await box.execInSandbox(["ln", "-sfn", cfg.sandbox.codexBin, CODEX_PATH_LINK], {
    user: "root",
    timeoutMs: 15_000,
  });
  if (link.code !== 0)
    log.warn("could not put the pinned codex on PATH", {
      error: (link.stderr || link.stdout).trim().slice(0, 200),
    });
}

/**
 * A separate managed policy avoids rewriting the user's persistent config. The policy names
 * capability URLs, so it goes in on stdin: an argv shows up in `ps` on the node and in the box.
 */
export async function enforceCodexIsolation(ctx: ContainerContext): Promise<void> {
  const { box, cfg } = ctx;
  const script = `import os, pathlib, sys, tempfile
directory = pathlib.Path('/etc/codex')
target = directory / 'requirements.toml'
if directory.is_symlink() or target.is_symlink():
    raise SystemExit('Refusing symlink at Codex policy path')
directory.mkdir(mode=0o755, parents=True, exist_ok=True)
if target.exists() and not target.read_text().startswith(sys.argv[1] + '\\n'):
    raise SystemExit('Existing unmanaged Codex requirements; merge policy explicitly')
os.chown(directory, 0, 0)
os.chmod(directory, 0o755)
with tempfile.NamedTemporaryFile(mode='w', dir=directory, delete=False) as f:
    temporary = f.name
    f.write(sys.stdin.read())
try:
    os.chmod(temporary, 0o644)
    os.replace(temporary, target)
finally:
    if os.path.exists(temporary): os.unlink(temporary)
`;
  const result = await box.execInSandbox(["python3", "-c", script, CODEX_ISOLATION_MARKER], {
    user: "root",
    stdin: codexRequirementsToml(cfg),
  });
  if (result.code !== 0)
    throw new Error(`Cannot enforce sandbox Codex MCP isolation: ${result.stderr.trim() || result.stdout.trim()}`);
}

export function codexAppServerArgv(ctx: ContainerContext, extraConfig: string[] = []): string[] {
  const { cfg } = ctx;
  const s = cfg.sandbox;
  // The agent's clock ("today", `date`) is the deployment's zone, not the image's TZ.
  return [
    "env",
    `CODEX_HOME=${s.containerCodexHome}`,
    `TZ=${cfg.browser.timezone}`,
    s.codexBin,
    "app-server",
    "--listen",
    "stdio://",
    ...extraConfig,
    ...CODEX_ISOLATION_OVERRIDES,
  ];
}

/**
 * Start the app-server under the bridge that outlives this control plane (appServerBridge.ts),
 * detached; `key` names how it was started. A bridge already serving is left as it is.
 */
export async function startCodexBridge(
  ctx: ContainerContext,
  extraConfig: string[],
  secretEnv: Record<string, string>,
  key: string,
): Promise<void> {
  const { box, cfg } = ctx;
  const bridge = appServerBridgePaths(cfg.sandbox.containerCodexHome);
  await box.execInSandbox(["mkdir", "-p", path.posix.dirname(bridge.script)], { timeoutMs: 30_000 });
  await box.writeFileInSandbox(bridge.script, APP_SERVER_BRIDGE_JS);
  const res = await box.execDetached(
    ["node", bridge.script, "serve", bridge.socket, key, "--", ...box.codexAppServerArgv(extraConfig)],
    { env: secretEnv },
  );
  if (res.code !== 0) throw new Error(`failed to start the codex bridge: ${res.stderr.trim()}`);
}

/**
 * Ensure the pinned Claude Code CLI exists in the persistent volume, and that
 * its config dir imports the workspace AGENTS.md (Codex reads that file
 * natively; Claude Code reads CLAUDE.md) and the long-term memory Codex keeps.
 * Never silently runs another version.
 */
export async function ensureClaudeCli(ctx: ContainerContext): Promise<void> {
  const { box, cfg, log } = ctx;
  const c = cfg.claudeCode;
  const user = cfg.sandbox.containerUser;
  const probe = await box.execInSandbox([c.bin, "--version"], { user, timeoutMs: 30_000 });
  if (probe.code !== 0 || !probe.stdout.startsWith(`${c.version} `)) {
    log.warn("installing pinned sandbox claude code cli", { wanted: c.version, prefix: c.prefix });
    const install = await box.execInSandbox(
      ["npm", "install", "--prefix", c.prefix, "--no-audit", "--no-fund", `@anthropic-ai/claude-code@${c.version}`],
      { user, timeoutMs: 600_000 },
    );
    if (install.code !== 0) {
      throw new Error(t().sandbox.claudeInstallFailed(c.version, install.stderr.trim() || install.stdout.trim()));
    }
    const verify = await box.execInSandbox([c.bin, "--version"], { user, timeoutMs: 30_000 });
    if (verify.code !== 0 || !verify.stdout.startsWith(`${c.version} `)) {
      throw new Error(t().sandbox.claudeVerifyFailed(c.version, verify.stdout.trim() || verify.stderr.trim()));
    }
  }
  const memory = claudeCodeUserMemory(cfg.sandbox.containerWorkspaceDir, cfg.sandbox.containerCodexHome);
  const seeded = await box.execInSandbox(["sh", "-c", 'mkdir -p "$1" && cat > "$1/CLAUDE.md"', "sh", c.configDir], {
    user,
    stdin: memory,
    timeoutMs: 30_000,
  });
  if (seeded.code !== 0) throw new Error(t().sandbox.claudeConfigFailed(seeded.stderr.trim()));
}

/** Whether the Claude Code session file for this UUID has been written yet. */
export async function claudeSessionExists(ctx: ContainerContext, sessionId: string): Promise<boolean> {
  const { box, cfg } = ctx;
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return false;
  const res = await box.execInSandbox(
    ["find", path.posix.join(cfg.claudeCode.configDir, "projects"), "-maxdepth", "2", "-name", `${sessionId}.jsonl`],
    { timeoutMs: 30_000 },
  );
  return res.code === 0 && res.stdout.trim().length > 0;
}
