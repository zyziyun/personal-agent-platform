import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../config.js";
import type { Logger } from "../../common/logger.js";
import type { ContainerState, ExecRequest, ExecResult, SandboxSpec } from "../../common/protocol.js";
import { TAB_TOOL_TIMEOUT_SEC } from "../browser/tabs.js";
import { appServerBridgePaths } from "../codex/appServerBridge.js";
import type { SandboxNode, SandboxBackend } from "./node.js";
import * as seeding from "./containerSeed.js";
import * as cli from "./containerCli.js";
import * as browser from "./containerBrowser.js";

export type { ContainerState };
/** One finished command inside the sandbox. */
export type DockerRunResult = ExecResult;
export { IMAGE_BROWSER } from "./containerBrowser.js";
export { parseCodexVersion } from "./containerCli.js";

/**
 * What the helpers in containerSeed.ts, containerCli.ts and containerBrowser.ts act through:
 * the container's own methods (so a test that replaces one sees every caller use it), and
 * its config and logger.
 */
export interface ContainerContext {
  box: SandboxContainer;
  cfg: Config;
  log: Logger;
}

/**
 * One account's sandbox container, as the control plane sees it. The container
 * itself lives on a sandbox node (sandboxd), which owns Docker there; this class
 * turns the control plane's needs into the node's fixed operations and keeps
 * everything that is about the agent runtime (CLIs, skills, policies, browser
 * set-up) on this side.
 */
export class SandboxContainer {
  #cfg: Config;
  #log: Logger;
  #node: SandboxNode;
  #ctx: ContainerContext;

  constructor(cfg: Config, log: Logger, node: SandboxNode) {
    this.#cfg = cfg;
    this.#log = log;
    this.#node = node;
    this.#ctx = { box: this, cfg, log };
  }

  get name(): string {
    return this.#cfg.sandbox.containerName;
  }

  /** The node this sandbox lives on. */
  get node(): SandboxNode {
    return this.#node;
  }

  /** What the node needs to create or adopt this container. */
  spec(): SandboxSpec {
    const s = this.#cfg.sandbox;
    const member =
      this.#cfg.memberRuntime && s.networkName
        ? { networkName: s.networkName, gatewayPort: this.#cfg.memberModelPort ?? 4996 }
        : undefined;
    return {
      name: this.name,
      image: s.image,
      hostPort: s.hostPort,
      workspaceVolume: s.workspaceVolume,
      codexVolume: s.codexVolume,
      browserVolume: s.browserVolume,
      containerWorkspaceDir: s.containerWorkspaceDir,
      containerCodexHome: s.containerCodexHome,
      containerUser: s.containerUser,
      // The image pins TZ=Asia/Singapore; a new sandbox lives in the deployment's zone instead.
      extraEnv: s.extraEnv.some((e) => e.startsWith("TZ="))
        ? s.extraEnv
        : [...s.extraEnv, `TZ=${this.#cfg.browser.timezone}`],
      ...(member
        ? { member }
        : this.#cfg.protectedMemberPorts?.length
          ? { peerPorts: this.#cfg.protectedMemberPorts }
          : {}),
    };
  }

  async inspect(): Promise<ContainerState> {
    return await this.#node.inspect(this.name);
  }

  async ensureRunning(): Promise<ContainerState> {
    // The node creates or starts the container, waits for it, isolates its network
    // and fixes ownership; the agent runtime inside is provisioned from here.
    const spec = this.spec();
    const t0 = Date.now();
    await this.#node.ensure(this.name, { spec, readyTimeoutMs: this.#cfg.sandbox.readyTimeoutMs });
    const tNode = Date.now();
    // Member ports recorded while this (owner) container was stopped or starting.
    const peers = this.#cfg.protectedMemberPorts ?? [];
    if (!spec.member && peers.some((p) => !spec.peerPorts?.includes(p))) await this.#node.peerPorts(this.name, peers);
    // Independent of each other: every docker exec costs ~0.1 s on a node, so they overlap.
    await Promise.all([this.ensureCodexCli(), this.seedWorkspace(), this.waitSurfaces()]);
    this.#log.info("sandbox container provisioned", { nodeMs: tNode - t0, provisionMs: Date.now() - tNode });
    return await this.inspect();
  }

  /** Prevent the owner's tools reaching member APIs through Docker Desktop host forwarding. */
  protectMemberPorts(ports: number[]): Promise<void> {
    if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535))
      return Promise.reject(new Error("Invalid peer port"));
    this.#cfg.protectedMemberPorts = [...new Set([...(this.#cfg.protectedMemberPorts ?? []), ...ports])];
    // A stopped (idle) container gets the rules when it next starts (ensureRunning).
    return this.inspect().then((state) =>
      state.running ? this.#node.peerPorts(this.name, this.#cfg.protectedMemberPorts!) : undefined,
    );
  }

  /** Reachability of the sandbox's own web surfaces, probed through the node. */
  async surfaces(): Promise<Record<string, boolean>> {
    const targets: Record<string, string> = {
      terminal: "/terminal",
      browserUi: "/browser-ui",
      desktop: "/vnc/vnc.html",
      codeServer: "/code-server/",
      jupyter: "/jupyter/lab",
    };
    const out: Record<string, boolean> = {};
    await Promise.all(
      Object.entries(targets).map(async ([name, path]) => {
        try {
          const res = await this.fetch(path, { redirect: "manual", signal: AbortSignal.timeout(6000) });
          await res.body?.cancel();
          out[name] = res.status < 500;
        } catch {
          out[name] = false;
        }
      }),
    );
    return out;
  }

  /** Wait until the terminal answers; the editor and notebook start on first use (programs.ts). */
  async waitSurfaces(timeoutMs = 120_000): Promise<Record<string, boolean>> {
    const required = ["terminal"];
    const deadline = Date.now() + timeoutMs;
    let last: Record<string, boolean> = {};
    for (;;) {
      last = await this.surfaces();
      if (required.every((name) => last[name])) return last;
      if (Date.now() > deadline) {
        this.#log.warn("some sandbox surfaces are not ready", { surfaces: last });
        return last;
      }
      await delay(3000);
    }
  }

  async isReady(): Promise<boolean> {
    try {
      const res = await this.fetch("/health", { signal: AbortSignal.timeout(4000) });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Average CPU use over `seconds` of everything in the container except the
   * browser (percent of one core), or null when unknown. Chromium is left out:
   * its own rendering is not anyone's work, and a browser that was never released
   * would otherwise always count. Reaped children's time is included, so a build
   * of many short processes still shows.
   */
  async cpuPercent(seconds = 10): Promise<number | null> {
    const res = await this.execInSandbox(["python3", "-"], {
      user: "root",
      stdin: workCpuScript(seconds),
      timeoutMs: (seconds + 20) * 1000,
    }).catch(() => null);
    const value = Number(res?.stdout.trim());
    return res?.code === 0 && res.stdout.trim() !== "" && Number.isFinite(value) ? value : null;
  }

  async stop(): Promise<void> {
    await this.#node.stop(this.name);
  }

  async restart(): Promise<ContainerState> {
    return await this.#node.restart(this.name, this.#cfg.sandbox.readyTimeoutMs);
  }

  /** `fetch` against the sandbox's web port (its sandbox API and surfaces). */
  async fetch(pathname: string, init: RequestInit = {}): Promise<Response> {
    return await this.#node.fetch(this.name, pathname, init);
  }

  /** Where raw HTTP/WebSocket proxying of this sandbox's web port goes. */
  backend(): SandboxBackend {
    return this.#node.backend(this.name);
  }

  /** Write a file inside the sandbox by streaming content to stdin (content is never shell-interpolated). */
  async writeFileInSandbox(
    filePath: string,
    content: string,
    opts: { user?: string; onlyIfAbsent?: boolean } = {},
  ): Promise<void> {
    const script = opts.onlyIfAbsent ? '[ -f "$1" ] || cat > "$1"' : 'cat > "$1"';
    const res = await this.execInSandbox(["bash", "-lc", script, "write-file", filePath], {
      user: opts.user,
      stdin: content,
      timeoutMs: 120_000,
    });
    if (res.code !== 0) throw new Error(`failed to write ${filePath}: ${res.stderr.trim()}`);
  }

  /**
   * Ensure the pinned Codex CLI exists in the persistent volume, installed once from npm when missing or of
   * another version; containerCli.ts.
   */
  async ensureCodexCli(): Promise<{ version: string; installed: boolean }> {
    return await cli.ensureCodexCli(this.#ctx);
  }

  /** Seed the workspace's AGENTS.md, Codex config and every skill; containerSeed.ts. */
  async seedWorkspace(): Promise<void> {
    await seeding.seedWorkspace(this.#ctx);
  }

  /** The mail skill, its scripts and the pinned himalaya and ortie binaries; containerSeed.ts. */
  async seedMail(): Promise<void> {
    await seeding.seedMail(this.#ctx);
  }

  /** The sharepages skill, its CLI, SDK and publish token; containerSeed.ts. */
  async seedShare(): Promise<void> {
    await seeding.seedShare(this.#ctx);
  }

  /** The widgets skill, its CLI and runtime; containerSeed.ts. */
  async seedWidgets(): Promise<void> {
    await seeding.seedWidgets(this.#ctx);
  }

  /** The HTML-to-PNG skill and its renderer; containerSeed.ts. */
  async seedGraphic(): Promise<void> {
    await seeding.seedGraphic(this.#ctx);
  }

  /** The market data skill and its CLI; containerSeed.ts. */
  async seedMarket(): Promise<void> {
    await seeding.seedMarket(this.#ctx);
  }

  /** Install the market skill's pinned libraries; true when this call installed them. containerSeed.ts. */
  async ensureMarketLibraries(): Promise<boolean> {
    return await seeding.ensureMarketLibraries(this.#ctx);
  }

  /** The knowledge base's skill and CLI; containerSeed.ts. */
  async seedTaskKb(): Promise<void> {
    await seeding.seedTaskKb(this.#ctx);
  }

  /** The photo retouching skill and its CLI; containerSeed.ts. */
  async seedPhoto(): Promise<void> {
    await seeding.seedPhoto(this.#ctx);
  }

  /** Install the photo skill's pinned libraries and models; true when this call installed them. containerSeed.ts. */
  async ensurePhotoLibraries(): Promise<boolean> {
    return await seeding.ensurePhotoLibraries(this.#ctx);
  }

  /** Write the root-owned Codex MCP policy, /etc/codex/requirements.toml; containerCli.ts. */
  async enforceCodexIsolation(): Promise<void> {
    await cli.enforceCodexIsolation(this.#ctx);
  }

  /**
   * Spawn `docker exec -i` with a fixed prefix for the sandbox Codex process.
   *
   * `secretEnv` values are passed through the docker CLI's own environment and
   * referenced by name only (`-e NAME`), so a key never appears in argv or in a
   * host process listing. The isolation flags keep their exact order and
   * semantics; `secretEnv` never changes them.
   */
  spawnCodexAppServer(extraConfig: string[] = [], secretEnv: Record<string, string> = {}): ChildProcess {
    return this.spawnInSandbox({ argv: this.codexAppServerArgv(extraConfig), env: secretEnv });
  }

  codexAppServerArgv(extraConfig: string[] = []): string[] {
    return cli.codexAppServerArgv(this.#ctx, extraConfig);
  }

  /** Start the app-server under the bridge that outlives this control plane; containerCli.ts. */
  async startCodexBridge(extraConfig: string[], secretEnv: Record<string, string>, key: string): Promise<void> {
    await cli.startCodexBridge(this.#ctx, extraConfig, secretEnv, key);
  }

  /** Join the bridge's app-server over stdio; exits with code 3 at once when no bridge serves. */
  attachCodexBridge(): ChildProcess {
    const bridge = appServerBridgePaths(this.#cfg.sandbox.containerCodexHome);
    return this.spawnInSandbox({ argv: ["node", bridge.script, "attach", bridge.socket] });
  }

  /** Ensure the pinned Claude Code CLI and its CLAUDE.md; containerCli.ts. */
  async ensureClaudeCli(): Promise<void> {
    await cli.ensureClaudeCli(this.#ctx);
  }

  /** Whether the Claude Code session file for this UUID has been written yet. */
  async claudeSessionExists(sessionId: string): Promise<boolean> {
    return await cli.claudeSessionExists(this.#ctx, sessionId);
  }

  /** Last resort after an unanswered interrupt: the CLI's argv carries its session UUID. */
  async killClaudeSession(sessionId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(sessionId)) return;
    await this.execInSandbox(["pkill", "-KILL", "-f", sessionId], { timeoutMs: 15_000 });
  }

  /** One Claude Code print-mode process speaking stream-json over stdio. */
  spawnClaude(args: string[], secretEnv: Record<string, string>): ChildProcess {
    return this.spawnInSandbox({
      argv: [
        "env",
        `CLAUDE_CONFIG_DIR=${this.#cfg.claudeCode.configDir}`,
        "DISABLE_AUTOUPDATER=1",
        `TZ=${this.#cfg.browser.timezone}`,
        // A browser hand-over waits up to 30 minutes for the person inside one tool call.
        `MCP_TOOL_TIMEOUT=${TAB_TOOL_TIMEOUT_SEC * 1000}`,
        // Every MCP tool loaded up front, as Codex has them: with tool search the CLI listed them by name only, and
        // the agent rarely looked them up (it guessed the home town instead of reading pa_kb).
        "ENABLE_TOOL_SEARCH=false",
        this.#cfg.claudeCode.bin,
        ...args,
      ],
      workdir: this.#cfg.sandbox.containerWorkspaceDir,
      env: secretEnv,
    });
  }

  /**
   * A long-lived command inside the sandbox speaking over stdio. `env` values
   * travel to the node separately from argv and never appear in a process listing.
   */
  spawnInSandbox(req: { argv: string[]; user?: string; workdir?: string; env?: Record<string, string> }): ChildProcess {
    return this.#node.spawn(this.name, {
      argv: req.argv,
      user: req.user ?? this.#cfg.sandbox.containerUser,
      ...(req.workdir ? { workdir: req.workdir } : {}),
      env: req.env ?? {},
    });
  }

  /** Start a long-running sandbox process detached from this control plane (fixed argv). */
  async execDetached(
    argv: string[],
    opts: { user?: string; env?: Record<string, string> } = {},
  ): Promise<DockerRunResult> {
    return await this.#node
      .exec(this.name, {
        argv,
        user: opts.user ?? this.#cfg.sandbox.containerUser,
        env: opts.env ?? {},
        detached: true,
      })
      .catch(failed);
  }

  /** Disconnect the image's own browser clients from Chromium; returns what restarted. containerBrowser.ts. */
  async dropImageCdpClients(): Promise<string[]> {
    return await browser.dropImageCdpClients(this.#ctx);
  }

  /** Unpack the configured Chromium build once; null on another CPU architecture. containerBrowser.ts. */
  async ensureBrowserBuild(build: {
    packages: Array<{ url: string; sha256: string }>;
    arch: string;
  }): Promise<{ binary: string; libraryPath: string } | null> {
    return await browser.ensureBrowserBuild(this.#ctx, build);
  }

  /** Keep cookies when the browser exits, through a managed policy; containerBrowser.ts. */
  async keepBrowserCookies(file?: string): Promise<boolean> {
    return await browser.keepBrowserCookies(this.#ctx, file);
  }

  /** Make the desktop work from a phone; containerBrowser.ts. */
  async patchNoVnc(): Promise<boolean> {
    return await browser.patchNoVnc(this.#ctx);
  }

  /** From the next container start on, a released browser is not started at boot; containerBrowser.ts. */
  async patchBrowserBoot(): Promise<boolean> {
    return await browser.patchBrowserBoot(this.#ctx);
  }

  /** Make the sandbox Chromium present itself consistently; true when it was restarted. containerBrowser.ts. */
  async alignBrowserIdentity(
    timezone: string,
    build: { binary: string; libraryPath: string } | null = null,
    backupPath?: string,
  ): Promise<boolean> {
    return await browser.alignBrowserIdentity(this.#ctx, timezone, build, backupPath);
  }

  /**
   * Run a one-shot command inside the sandbox (fixed argv, no shell expansion by
   * us). `stdin` is only ever control-plane content, never user input.
   */
  async execInSandbox(
    argv: string[],
    opts: { timeoutMs?: number; user?: string; stdin?: string } = {},
  ): Promise<DockerRunResult> {
    const req: ExecRequest = {
      argv,
      user: opts.user ?? this.#cfg.sandbox.containerUser,
      timeoutMs: opts.timeoutMs ?? 60_000,
    };
    if (opts.stdin !== undefined) req.stdin = opts.stdin;
    return await this.#node.exec(this.name, req).catch(failed);
  }
}

/**
 * A command the node could not run (unreachable, refused, timed out) reads like
 * one that failed, as `docker exec` did when the daemon was down: callers check
 * the code and report it.
 */
function failed(err: unknown): DockerRunResult {
  return { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
}

/** Python run inside the sandbox by `cpuPercent`; reads /proc only. */
function workCpuScript(seconds: number): string {
  return `import os, time
def snap():
    out = {}
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or pid == str(os.getpid()):
            continue
        try:
            raw = open("/proc/%s/stat" % pid).read()
        except OSError:
            continue
        if raw[raw.index("(") + 1:raw.rindex(")")].startswith("chrom"):
            continue
        f = raw[raw.rindex(")") + 2:].split()
        out[pid] = sum(int(x) for x in f[11:15])
    return out
a = snap()
time.sleep(${seconds})
b = snap()
used = sum(v - a.get(p, 0) for p, v in b.items() if v >= a.get(p, 0))
print(used / os.sysconf("SC_CLK_TCK") / ${seconds} * 100)
`;
}
