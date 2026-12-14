import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import type { Logger } from "../../common/logger.js";
import type { SandboxContainer } from "../sandbox/container.js";
import { t } from "../i18n/index.js";
import { quoteArg } from "./paths.js";
import { DocumentError, SCRIPT_FILES, type DocumentReadiness, type ScriptName } from "./model.js";
import { asBoolMap, installMessage, parseJsonLine, rootInstallMessage } from "./messages.js";

/**
 * The sandbox document toolchain: the managed scripts, the readiness probe and the
 * two-step install. DocumentService owns one and delegates to it.
 */
export class DocumentToolchain {
  readonly #cfg: Config;
  readonly #log: Logger;
  readonly #container: SandboxContainer;
  #readiness: DocumentReadiness | null = null;
  #readinessAt = 0;
  #readinessInFlight: Promise<DocumentReadiness> | null = null;
  #provisionInFlight: Promise<{ ok: boolean; message: string; readiness: DocumentReadiness }> | null = null;
  #scriptsReady = false;

  constructor(cfg: Config, log: Logger, container: SandboxContainer) {
    this.#cfg = cfg;
    this.#log = log;
    this.#container = container;
  }

  /** The last readiness probe result, if any. */
  get current(): DocumentReadiness | null {
    return this.#readiness;
  }

  scriptPath(name: ScriptName): string {
    return this.#scriptPath(name);
  }

  get cacheRoot(): string {
    return path.posix.join(this.#cfg.documents.toolDir, "cache");
  }

  /** Content hash of the managed scripts, so a stale in-container copy is replaced. */
  #scriptContents(): Record<ScriptName, string> {
    const dir = path.join(import.meta.dirname, "scripts");
    const out = {} as Record<ScriptName, string>;
    for (const name of SCRIPT_FILES) {
      out[name] = fs.readFileSync(path.join(dir, name), "utf8");
    }
    return out;
  }

  #scriptsDigest(contents: Record<ScriptName, string>): string {
    const hash = createHash("sha256");
    for (const name of SCRIPT_FILES) hash.update(`${name}\u0000${contents[name]}\u0000`);
    return hash.digest("hex");
  }

  /**
   * Make sure the container holds the current managed scripts. Written into the
   * persistent tool directory (never the image), and only when the recorded
   * digest differs, so a normal request is a single cheap `cat`.
   */
  async ensureScripts(): Promise<void> {
    if (this.#scriptsReady) return;
    const contents = this.#scriptContents();
    const digest = this.#scriptsDigest(contents);
    const scriptDir = path.posix.join(this.#cfg.documents.toolDir, "scripts");
    const markerPath = path.posix.join(this.#cfg.documents.toolDir, ".scripts.sha256");
    const marker = await this.#container.execInSandbox(["cat", markerPath], { timeoutMs: 15_000 });
    if (marker.code === 0 && marker.stdout.trim() === digest) {
      this.#scriptsReady = true;
      return;
    }
    const mkdir = await this.#container.execInSandbox(["mkdir", "-p", scriptDir], { timeoutMs: 15_000 });
    if (mkdir.code !== 0) {
      throw new DocumentError(
        "tools_not_ready",
        t().documents.scriptDirFailed((mkdir.stderr || mkdir.stdout).trim().slice(0, 200)),
        503,
      );
    }
    for (const name of SCRIPT_FILES) {
      const target = path.posix.join(scriptDir, name);
      await this.#container.writeFileInSandbox(target, contents[name]);
    }
    // A plain `chmod 0755` per file: the previous single command quoted a glob,
    // so the shell never expanded it and chmod failed silently (exit code was
    // not checked), leaving the scripts non-executable.
    for (const name of SCRIPT_FILES) {
      const target = path.posix.join(scriptDir, name);
      const chmod = await this.#container.execInSandbox(["chmod", "0755", target], { timeoutMs: 15_000 });
      if (chmod.code !== 0) {
        throw new DocumentError(
          "tools_not_ready",
          t().documents.scriptChmodFailed((chmod.stderr || chmod.stdout).trim().slice(0, 200)),
          503,
        );
      }
    }
    // The render cache must exist and be writable by the sandbox user before the
    // first render; create it here so a root-provisioned tree cannot leave it
    // root-owned.
    await this.#container.execInSandbox(["mkdir", "-p", this.cacheRoot], { timeoutMs: 15_000 });
    // The published CLI is a copy of the script we just rewrote. Refresh it here
    // so a start that updates the scripts cannot leave the sandbox running an
    // old `pa-doc` (the skill and README name this exact path). Only refresh an
    // already-published CLI: before provisioning there is nothing to update, and
    // provision.sh publishes it as part of install.
    const cliPath = path.posix.join(this.#cfg.documents.toolDir, "bin", "pa-doc");
    const published = await this.#container.execInSandbox(["test", "-x", cliPath], { timeoutMs: 15_000 });
    if (published.code === 0) {
      const refresh = await this.#container.execInSandbox(
        [
          "bash",
          "-c",
          `mkdir -p -- ${quoteArg(path.posix.dirname(cliPath))} && cp -- ${quoteArg(path.posix.join(scriptDir, "pa-doc"))} ${quoteArg(cliPath)} && chmod 0755 -- ${quoteArg(cliPath)}`,
        ],
        { timeoutMs: 15_000 },
      );
      if (refresh.code !== 0) {
        this.#log.warn("could not refresh the published sandbox document CLI", {
          error: (refresh.stderr || refresh.stdout).trim().slice(0, 200),
        });
      }
    }
    await this.#container.writeFileInSandbox(markerPath, `${digest}\n`);
    this.#scriptsReady = true;
  }

  #scriptPath(name: ScriptName): string {
    return path.posix.join(this.#cfg.documents.toolDir, "scripts", name);
  }

  /** Probe tool readiness, reusing a recent result so a page load is not a fork storm. */
  async readiness(force = false): Promise<DocumentReadiness> {
    if (!this.#cfg.documents.enabled) return this.#disabledReadiness();
    const now = Date.now();
    if (!force && this.#readiness && now - this.#readinessAt < this.#cfg.documents.readinessTtlMs) {
      return this.#readiness;
    }
    if (this.#readinessInFlight) return await this.#readinessInFlight;
    this.#readinessInFlight = this.#probeReadiness();
    try {
      const result = await this.#readinessInFlight;
      this.#readiness = result;
      this.#readinessAt = Date.now();
      return result;
    } finally {
      this.#readinessInFlight = null;
    }
  }

  #disabledReadiness(): DocumentReadiness {
    return {
      enabled: false,
      ready: false,
      previewReady: false,
      authoringReady: false,
      version: null,
      tools: {},
      python: {},
      missing: [],
      error: t().documents.disabledByConfig,
      checkedAt: Date.now(),
    };
  }

  #unready(error: string): DocumentReadiness {
    return {
      enabled: true,
      ready: false,
      previewReady: false,
      authoringReady: false,
      version: null,
      tools: {},
      python: {},
      missing: [],
      error,
      checkedAt: Date.now(),
    };
  }

  async #probeReadiness(): Promise<DocumentReadiness> {
    try {
      await this.ensureScripts();
      const result = await this.#container.execInSandbox(
        ["bash", this.#scriptPath("provision.sh"), "check", this.#cfg.documents.toolDir],
        {
          timeoutMs: 60_000,
        },
      );
      if (result.code !== 0) {
        return this.#unready(
          t().documents.checkExit(result.code, (result.stderr || result.stdout).trim().slice(0, 300)),
        );
      }
      const parsed = parseJsonLine(result.stdout);
      if (!parsed) return this.#unready(t().documents.checkUnparsable);
      return {
        enabled: true,
        ready: parsed.ready === true,
        previewReady: parsed.previewReady === true,
        authoringReady: parsed.authoringReady === true,
        version: typeof parsed.version === "string" ? parsed.version : null,
        tools: asBoolMap(parsed.tools),
        python: asBoolMap(parsed.python),
        missing: Array.isArray(parsed.missing) ? parsed.missing.map(String) : [],
        error: null,
        checkedAt: Date.now(),
      };
    } catch (err) {
      return this.#unready(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Content of the root-side install step, read from the deployed control plane
   * (never from a path the sandbox user can write). Root executes exactly this.
   */
  #rootInstallScript(): string {
    return fs.readFileSync(path.join(import.meta.dirname, "scripts", "install-root.sh"), "utf8");
  }

  /**
   * Install the toolchain into the sandbox, in two steps with different
   * privileges:
   *
   *   1. root installs OS packages and grants the sandbox user write access to
   *      the managed tool directory. The script content is fixed argv supplied
   *      by the control plane, so a compromised `gem` account cannot change what
   *      root runs; it never touches /etc/codex.
   *   2. the sandbox user creates the isolated venv, installs the Python
   *      libraries, and publishes the CLI inside that directory.
   *
   * Both steps are idempotent and report failure as data. Nothing here is on a
   * request hot path: it runs in the background after a sandbox start
   * (`ensureProvisioned`) or when the owner asks for a repair. Callers that
   * arrive while an install is running share it, so apt never runs twice at once.
   */
  async provision(): Promise<{ ok: boolean; message: string; readiness: DocumentReadiness }> {
    if (!this.#cfg.documents.enabled) {
      throw new DocumentError("disabled", t().documents.disabled, 409);
    }
    this.#provisionInFlight ??= this.#provision().finally(() => {
      this.#provisionInFlight = null;
    });
    return await this.#provisionInFlight;
  }

  /**
   * Every sandbox comes with the document tools: after a start, whatever is
   * missing (a new account, a container that was created again) is installed
   * without anyone asking. A sandbox that already has them costs one check.
   */
  async ensureProvisioned(): Promise<void> {
    if (!this.#cfg.documents.enabled) return;
    if ((await this.readiness(true)).ready) return;
    this.#log.info("document tools missing; installing");
    const result = await this.provision();
    if (result.ok) this.#log.info("document tools installed", { message: result.message });
    else this.#log.warn("document tools not installed", { message: result.message, missing: result.readiness.missing });
  }

  async #provision(): Promise<{ ok: boolean; message: string; readiness: DocumentReadiness }> {
    // Ordering matters. `ensureScripts()` writes into the managed tool directory,
    // which on an already-provisioned sandbox is owned by root - so calling it
    // first would throw and the root repair step could never run. The read-only
    // preflight below uses only fixed argv (no managed script), so it always
    // works and tells us whether the root step is needed.
    const pre = await this.#sandboxProbe();
    const steps: string[] = [];

    if (pre.needsRoot) {
      const root = await this.#runRootInstall();
      if (!root.ok) {
        const readiness = await this.readiness(true);
        return { ok: false, message: root.message, readiness };
      }
      steps.push(root.aptRan ? t().documents.install.stepSystem : t().documents.install.stepToolDir);
    }

    // Only now is the directory writable by the sandbox user, so the managed
    // scripts can be (re)written.
    await this.ensureScripts();

    // Sandbox-user step: venv + Python libraries + published CLI.
    const result = await this.#container.execInSandbox(
      ["bash", this.#scriptPath("provision.sh"), "install", this.#cfg.documents.toolDir],
      { timeoutMs: Math.max(this.#cfg.documents.timeoutMs, 600_000) },
    );
    const parsed = parseJsonLine(result.stdout);
    const message = installMessage(parsed, this.#cfg.documents.toolDir) ?? t().documents.install.exitCode(result.code);
    if (result.code === 0 && parsed?.ok === true && parsed?.code === "installed")
      steps.push(t().documents.install.stepPython);

    // `ok` means the toolchain is actually usable, not merely that the last
    // command printed ok:true. `provision.sh check` always exits with ok:true
    // because the probe itself succeeded, which says nothing about readiness.
    const readiness = await this.readiness(true);
    const ok = readiness.ready;
    const summary = ok
      ? steps.length > 0
        ? t().documents.install.installed(steps)
        : t().documents.install.alreadyReady
      : message;
    return { ok, message: summary, readiness };
  }

  /**
   * Read-only preflight that does NOT need the managed scripts, so it works even
   * when the tool directory is root-owned and therefore not writable by the
   * sandbox user. Fixed argv only; the probe script is control-plane content.
   */
  async #sandboxProbe(): Promise<{
    needsRoot: boolean;
    toolDirWritable: boolean;
    venvPython: boolean;
    missing: string[];
  }> {
    const toolDir = this.#cfg.documents.toolDir;
    const probe = `import os, shutil, subprocess, sys
tool_dir = sys.argv[1]
missing = []
for cmd in ("soffice", "pdftoppm", "pdfinfo"):
    if not shutil.which(cmd):
        missing.append(cmd)
try:
    subprocess.run([sys.executable, "-c", "import ensurepip"], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
except Exception:
    missing.append("python3-venv")
fonts = ("/usr/share/fonts/truetype/noto", "/usr/share/fonts/opentype/noto")
if not any(os.path.isdir(d) for d in fonts):
    missing.append("cjk-fonts")
writable = os.path.isdir(tool_dir) and os.access(tool_dir, os.W_OK)
# A missing directory is only fixable by the root step when its parent is not
# writable by us either.
parent = os.path.dirname(tool_dir.rstrip("/")) or "/"
if not os.path.isdir(tool_dir) and not os.access(parent, os.W_OK):
    writable = False
venv_python = os.access(os.path.join(tool_dir, "venv", "bin", "python"), os.X_OK)
print(",".join(missing) if missing else "-")
print("writable" if writable else "readonly")
print("venv" if venv_python else "novenv")
`;
    let stdout = "";
    try {
      const res = await this.#container.execInSandbox(["python3", "-c", probe, toolDir], { timeoutMs: 30_000 });
      if (res.code !== 0)
        return { needsRoot: true, toolDirWritable: false, venvPython: false, missing: ["probe_failed"] };
      stdout = res.stdout;
    } catch (err) {
      // A probe failure must not be reported as "nothing to do": ask for the
      // root step, which is idempotent and re-verifies everything itself.
      this.#log.warn("document sandbox probe failed", { error: String(err) });
      return { needsRoot: true, toolDirWritable: false, venvPython: false, missing: ["probe_failed"] };
    }
    const lines = stdout.trim().split("\n");
    const missing = (lines[0] ?? "-") === "-" ? [] : (lines[0] ?? "").split(",").filter(Boolean);
    const toolDirWritable = (lines[1] ?? "") === "writable";
    const venvPython = (lines[2] ?? "") === "venv";
    return { needsRoot: missing.length > 0 || !toolDirWritable, toolDirWritable, venvPython, missing };
  }

  /**
   * Run the fixed root install step. `install-root.sh` content is passed to
   * `bash -s` on stdin, so root never reads a script from a user-writable path.
   */
  async #runRootInstall(): Promise<{ ok: boolean; ran: boolean; aptRan: boolean; message: string }> {
    let script: string;
    try {
      script = this.#rootInstallScript();
    } catch (err) {
      return {
        ok: false,
        ran: false,
        aptRan: false,
        message: t().documents.install.rootScriptMissing(err instanceof Error ? err.message : String(err)),
      };
    }
    const result = await this.#container.execInSandbox(
      [
        "bash",
        "-c",
        `bash -s -- ${quoteArg(this.#cfg.documents.toolDir)} ${quoteArg(this.#cfg.sandbox.containerUser)}`,
        "pa-doc-root-install",
      ],
      { timeoutMs: Math.max(this.#cfg.documents.timeoutMs, 900_000), user: "root", stdin: script },
    );
    const parsed = parseJsonLine(result.stdout);
    if (result.code !== 0 || !parsed) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 300);
      return {
        ok: false,
        ran: true,
        aptRan: true,
        message: detail ? t().documents.install.rootFailed(detail) : t().documents.install.rootExitCode(result.code),
      };
    }
    if (parsed.ok !== true) {
      return {
        ok: false,
        ran: true,
        aptRan: false,
        message: rootInstallMessage(parsed) ?? t().documents.install.rootFailedGeneric,
      };
    }
    return { ok: true, ran: true, aptRan: parsed.aptRan === true, message: t().documents.install.rootReady };
  }
}
