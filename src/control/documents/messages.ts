import { t, type Messages } from "../i18n/index.js";
import { DocumentError, type DocumentErrorCode } from "./model.js";

function parseJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split("\n").filter(Boolean);
  for (const line of [...lines].reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
  }
  return null;
}

function asBoolMap(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, boolean> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) out[key] = raw === true;
  return out;
}

type Words = Messages["documents"];

/**
 * What render.sh reports, by its code: the error it becomes and the words a
 * person reads. A code missing here keeps the script's own (English) message.
 */
const RENDER_FAILURES: Record<string, [DocumentErrorCode, number, (m: Words, mode: "preview" | "convert") => string]> =
  {
    outside_workspace: [
      "outside_workspace",
      400,
      (m, mode) => (mode === "preview" ? m.render.outsidePreview : m.render.outsideConvert),
    ],
    outdir_outside_workspace: ["outside_workspace", 400, (m) => m.render.outdirOutside],
    outdir_not_found: ["not_found", 404, (m) => m.render.outdirNotFound],
    not_a_file: ["not_a_file", 400, (m) => m.notAFile],
    too_large: ["too_large", 413, (m) => m.render.tooLarge],
    empty_file: ["empty_file", 422, (m) => m.emptyFile],
    unsupported: ["unsupported", 415, (m) => m.previewUnsupported],
    missing_lo_run: ["missing_tool", 503, (m) => m.render.missingLoRun],
    missing_soffice: ["missing_tool", 503, (m) => m.render.missingSoffice],
    missing_pdftoppm: ["missing_tool", 503, (m) => m.render.missingPdftoppm],
    bad_format: ["bad_request", 400, (m) => m.render.badFormat],
    missing_path: ["bad_request", 400, (m) => m.render.missingPath],
    missing_outdir: ["bad_request", 400, (m) => m.render.missingOutdir],
    missing_cache_dir: ["bad_request", 400, (m) => m.render.missingCacheDir],
    bad_max_pages: ["bad_request", 400, (m) => m.render.badMaxPages],
    bad_cache_dir: ["bad_request", 400, (m) => m.render.badCacheDir],
    would_overwrite: ["bad_request", 400, (m) => m.wouldOverwrite],
    convert_failed: [
      "render_failed",
      422,
      (m, mode) => (mode === "preview" ? m.render.previewConvertFailed : m.render.convertFailed),
    ],
    no_output: ["render_failed", 422, (m) => m.render.noOutput],
    write_failed: ["render_failed", 422, (m) => m.render.writeFailed],
    no_pdf: ["render_failed", 422, (m) => m.render.noPdf],
    cache_write_failed: ["render_failed", 422, (m) => m.render.cacheWriteFailed],
    cache_error: ["render_failed", 422, (m) => m.render.cacheError],
    temp_error: ["render_failed", 422, (m) => m.render.tempError],
    render_failed: ["render_failed", 422, (m) => m.render.renderFailed],
    no_pages: ["render_failed", 422, (m) => m.render.noPages],
  };

function mapRenderFailure(parsed: Record<string, unknown>, mode: "preview" | "convert"): DocumentError {
  const code = typeof parsed.code === "string" ? parsed.code : "render_failed";
  const fallback = typeof parsed.message === "string" ? parsed.message : t().documents.previewFailed;
  const known = Object.hasOwn(RENDER_FAILURES, code) ? RENDER_FAILURES[code] : undefined;
  if (!known) return new DocumentError("render_failed", fallback, 422);
  const [errorCode, status, words] = known;
  return new DocumentError(errorCode, words(t().documents, mode), status);
}

/** What provision.sh reports, by its code; the script's own message for an unknown one. */
const INSTALL_MESSAGES: Record<string, (m: Words["install"], toolDir: string) => string> = {
  already: (m) => m.alreadyReady,
  cli_missing: (m) => m.cliMissing,
  cli_dir: (m) => m.cliDir,
  cli_copy_failed: (m) => m.cliCopyFailed,
  cli_chmod_failed: (m) => m.cliChmodFailed,
  bad_mode: (m) => m.badMode,
  tool_dir: (m, toolDir) => m.toolDir(toolDir),
  tool_dir_readonly: (m, toolDir) => m.toolDirReadonly(toolDir),
  need_root: (m) => m.needRoot,
  need_root_venv: (m) => m.needRootVenv,
  venv_failed: (m) => m.venvFailed,
  pip_failed: (m) => m.pipFailed,
  verify_failed: (m) => m.verifyFailed,
};

function installMessage(parsed: Record<string, unknown> | null, toolDir: string): string | null {
  const code = typeof parsed?.code === "string" ? parsed.code : "";
  if (Object.hasOwn(INSTALL_MESSAGES, code)) return INSTALL_MESSAGES[code]!(t().documents.install, toolDir);
  return typeof parsed?.message === "string" ? parsed.message : null;
}

/** What install-root.sh reports, by its code; the script's own message for an unknown one. */
const ROOT_INSTALL_MESSAGES: Record<string, (m: Words["install"], path: string) => string> = {
  missing_tool_dir: (m) => m.missingToolDir,
  bad_tool_dir: (m) => m.badToolDir,
  tool_dir_outside: (m) => m.toolDirOutside,
  no_apt: (m) => m.noApt,
  apt_update_failed: (m) => m.aptUpdateFailed,
  apt_install_failed: (m) => m.aptInstallFailed,
  no_user: (m) => m.noUser,
  tool_dir_symlink: (m, path) => m.toolDirSymlink(path),
  tool_dir: (m) => m.rootToolDir,
  chown_failed: (m) => m.chownFailed,
  chmod_failed: (m) => m.chmodFailed,
};

function rootInstallMessage(parsed: Record<string, unknown>): string | null {
  const code = typeof parsed.code === "string" ? parsed.code : "";
  if (Object.hasOwn(ROOT_INSTALL_MESSAGES, code)) {
    return ROOT_INSTALL_MESSAGES[code]!(t().documents.install, typeof parsed.path === "string" ? parsed.path : "");
  }
  return typeof parsed.message === "string" ? parsed.message : null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return t().documents.unknownSize;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export { parseJsonLine, asBoolMap, mapRenderFailure, installMessage, rootInstallMessage };
