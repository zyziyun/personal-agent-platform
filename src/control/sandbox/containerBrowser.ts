/**
 * Setting up the sandbox's Chromium from the control plane: a pinned newer build, the
 * identity sites see, the cookie policy, the noVNC and boot patches, and disconnecting
 * the image's own CDP clients. `SandboxContainer` keeps the same methods and delegates here.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import type { ContainerContext } from "./container.js";
import {
  NOVNC_HTML_PATH,
  NOVNC_RFB_PATH,
  NOVNC_UI_PATH,
  patchNoVncHtml,
  patchNoVncRfb,
  patchNoVncUi,
} from "./novncPatch.js";
import { GEM_INIT_PATH, patchGemInit } from "./browserBoot.js";

/** The image's own browser entry point, restored when no newer build is in use. */
export const IMAGE_BROWSER = "/usr/local/bin/browser";

/**
 * Disconnect the image's own browser clients from Chromium. python-server's
 * browser API and mcp-server-browser attach with unpatched Playwright/Puppeteer
 * the first time they are used (the browser wake path does so) and never let
 * go; while attached, sites detect every page of the browser as automated.
 * Both reconnect on their next use. python-server also serves the terminal (a
 * long-lived websocket that its session list does not show), so it is
 * restarted only with no connection to it and no shell command running.
 * A client counts as attached only when a socket to Chromium's debugging port
 * belongs to its own process tree: counting processes or sockets instead let
 * the lazily connecting tab server hide an attached mcp-server-browser, or its
 * short-lived sockets trigger a needless restart. "Running" shell statuses are
 * the set idle.ts's RUNNING_SHELL uses; any other status is finished, so a
 * session that ended some other way never keeps python-server attached.
 * Returns what restarted.
 */
export async function dropImageCdpClients(ctx: ContainerContext): Promise<string[]> {
  const { box, cfg } = ctx;
  const script = `set -u
# The clients run as the sandbox user, and this root lacks the capability to see other users'
# sockets: ask as that user, or no socket ever shows its owner.
cdp=" $(runuser -u "$1" -- ss -tnpH state established "( dport = :9222 )" | grep -o "pid=[0-9]*" | cut -d= -f2 | tr "\\n" " ")"
# A supervised program and every process under it (its CDP client may be a child).
tree() {
  all=$(supervisorctl pid "$1" 2>/dev/null || true); case "$all" in ""|0|*[!0-9]*) return;; esac
  new=$all
  while [ -n "$new" ]; do new=$(ps -eo pid=,ppid= | awk -v p=" $new " 'index(p, " " $2 " ") { printf "%s ", $1 }'); all="$all $new"; done
  echo "$all"
}
attached() { for p in $(tree "$1"); do case "$cdp " in *" $p "*) return 0;; esac; done; return 1; }
if attached mcp-server-browser; then supervisorctl restart mcp-server-browser >/dev/null 2>&1 && echo mcp-server-browser; fi
if attached python-server; then
  busy=$(curl -s -m 5 http://127.0.0.1:8091/v1/shell/sessions | python3 -c 'import json,sys; s=json.load(sys.stdin)["data"]["sessions"].values(); print(sum(1 for v in s if v.get("status") in ("running", "no_change_timeout")))' 2>/dev/null || echo unknown)
  clients=$(ss -tnH state established "( sport = :8091 )" | wc -l)
  # A signal, not restart: a client-side stop-then-start cut off mid-stop leaves it stopped; autorestart brings it back.
  # Return once the new one answers, as restart did: the caller goes on to use it.
  if [ "$busy" = 0 ] && [ "$clients" = 0 ]; then
    old=$(supervisorctl pid python-server 2>/dev/null || true)
    if supervisorctl signal TERM python-server >/dev/null 2>&1; then
      i=0
      while [ $i -lt 60 ]; do
        new=$(supervisorctl pid python-server 2>/dev/null || true)
        case "$new" in ""|0|"$old"|*[!0-9]*) ;; *) curl -s -m 2 -o /dev/null http://127.0.0.1:8091/v1/shell/sessions >/dev/null 2>&1 && break ;; esac
        sleep 1; i=$((i + 1))
      done
      echo python-server
    fi
  fi
fi`;
  const res = await box.execInSandbox(["sh", "-c", script, "sh", cfg.sandbox.containerUser], {
    timeoutMs: 120_000,
    user: "root",
  });
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Unpack the configured Chromium packages into the root-managed tool directory,
 * once: a present build answers immediately. Every download must match its
 * pinned SHA-256, and the tree is built beside the target before replacing it;
 * builds from other configurations are removed once no process runs from them
 * (deleting a running browser's files hangs it). Returns the browser and the
 * library directory it needs, or null on another CPU architecture.
 */
export async function ensureBrowserBuild(
  ctx: ContainerContext,
  build: {
    packages: Array<{ url: string; sha256: string }>;
    arch: string;
  },
): Promise<{ binary: string; libraryPath: string } | null> {
  const { box, cfg } = ctx;
  if (
    !build.packages.length ||
    build.packages.some((p) => !/^[a-f0-9]{64}$/.test(p.sha256) || !/^https:\/\//.test(p.url))
  ) {
    throw new Error("Invalid browser build package list");
  }
  const id = createHash("sha256")
    .update(build.packages.map((p) => p.sha256).join(","))
    .digest("hex")
    .slice(0, 12);
  const dir = path.posix.join(cfg.browser.toolDir, `chromium-${id}`);
  const script = `set -eu
arch=$1 dir=$2; shift 2
[ "$(uname -m)" = "$arch" ] || { echo other-arch; exit 0; }
# A fresh container has no tool directory yet (the browser helper creates it later).
mkdir -p "$(dirname "$dir")"
if [ ! -x "$dir/root/usr/lib/chromium/chromium" ]; then
  tmp=$(mktemp -d "$dir.XXXXXX"); trap 'rm -rf "$tmp"' EXIT
  while [ $# -gt 0 ]; do
    curl -fsSL --retry 2 -o "$tmp/pkg.deb" "$1"
    echo "$2  $tmp/pkg.deb" | sha256sum -c - >/dev/null
    dpkg-deb -x "$tmp/pkg.deb" "$tmp/root"
    rm -f "$tmp/pkg.deb"; shift 2
  done
  chmod -R a+rX "$tmp"; rm -rf "$dir"; mv "$tmp" "$dir"
fi
# A build the running browser still uses goes on a later start, once the browser has moved off it.
# chromium-<id>.XXXXXX is another start's download in progress (its own trap removes it).
for old in "$(dirname "$dir")"/chromium-*; do
  case "\${old##*/}" in *.*) continue;; esac
  [ "$old" = "$dir" ] || grep -qsF "$old/" /proc/[0-9]*/cmdline || rm -rf "$old"
done
# One a killed start left behind goes once nothing has touched it for an hour.
find "$(dirname "$dir")" -maxdepth 1 -name "chromium-*.*" -mmin +60 -exec rm -rf {} + || true
LD_LIBRARY_PATH="$dir/root/usr/lib/aarch64-linux-gnu" "$dir/root/usr/lib/chromium/chromium" --version >/dev/null
echo "$dir"`;
  const args = build.packages.flatMap((p) => [p.url, p.sha256]);
  const res = await box.execInSandbox(["sh", "-c", script, "sh", build.arch, dir, ...args], {
    user: "root",
    timeoutMs: 600_000,
  });
  const out = res.stdout.trim().split("\n").pop() ?? "";
  if (res.code !== 0 || !out)
    throw new Error(`Cannot install the browser build: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
  if (out === "other-arch") return null;
  return { binary: `${out}/root/usr/lib/chromium/chromium`, libraryPath: `${out}/root/usr/lib/aarch64-linux-gnu` };
}

/**
 * Keep cookies when the browser exits. The image copies its own Preferences over
 * the profile's on every container start, and they keep cookies for the session
 * only: every browser exit (a deploy, an identity check, an idle stop) deleted
 * every cookie and signed the person out of every site. A managed policy outranks
 * those Preferences, survives the copy, and Chromium reloads its policy directory
 * while running. True when the file changed.
 */
export async function keepBrowserCookies(
  ctx: ContainerContext,
  file = "/etc/chromium/policies/managed/pa-cookies.json",
): Promise<boolean> {
  const { box } = ctx;
  const body = `${JSON.stringify({ DefaultCookiesSetting: 1 })}\n`;
  const read = await box.execInSandbox(["cat", file], { user: "root", timeoutMs: 20_000 });
  if (read.code === 0 && read.stdout === body) return false;
  const write = await box.execInSandbox(
    [
      "python3",
      "-c",
      "import os,sys; p=sys.argv[1]; os.makedirs(os.path.dirname(p), exist_ok=True); t=p+'.pa-tmp'; open(t,'w').write(sys.stdin.read()); os.chmod(t,0o644); os.replace(t,p)",
      file,
    ],
    { user: "root", stdin: body, timeoutMs: 20_000 },
  );
  if (write.code !== 0) throw new Error(`browser cookie policy not written: ${write.stderr.trim()}`);
  return true;
}

/**
 * Make the desktop work from a phone (see novncPatch): one keyboard tap types
 * one key, and a long press holds the left button. The image stays pinned; its
 * noVNC files are patched in place once per container. True when a file changed.
 */
export async function patchNoVnc(ctx: ContainerContext): Promise<boolean> {
  // Imported modules first, then the files that load them under their new URLs.
  const rfb = await patchFile(ctx, NOVNC_RFB_PATH, patchNoVncRfb);
  const ui = await patchFile(ctx, NOVNC_UI_PATH, patchNoVncUi);
  const page = await patchFile(ctx, NOVNC_HTML_PATH, patchNoVncHtml);
  return rfb || ui || page;
}

/** From the next container start on, a released browser is not started at boot (browserBoot.ts). */
export async function patchBrowserBoot(ctx: ContainerContext): Promise<boolean> {
  return await patchFile(ctx, GEM_INIT_PATH, patchGemInit, 0o755);
}

/** Rewrite one root-owned file in the container through `patch`; true when it changed. */
async function patchFile(
  ctx: ContainerContext,
  file: string,
  patch: (source: string) => string | null,
  mode = 0o644,
): Promise<boolean> {
  const { box } = ctx;
  const read = await box.execInSandbox(["cat", file], { user: "root", timeoutMs: 20_000 });
  if (read.code !== 0) throw new Error(`${file} not readable: ${read.stderr.trim()}`);
  const patched = patch(read.stdout);
  if (patched === null) throw new Error(`${file} is not the version the patch knows`);
  if (patched === read.stdout) return false;
  const write = await box.execInSandbox(
    [
      "python3",
      "-c",
      "import os,sys; p=sys.argv[1]; t=p+'.pa-tmp'; open(t,'wb').write(sys.stdin.buffer.read()); os.chmod(t,int(sys.argv[2],8)); os.replace(t,p)",
      file,
      mode.toString(8),
    ],
    { user: "root", stdin: patched, timeoutMs: 20_000 },
  );
  if (write.code !== 0) throw new Error(`${file} not patched: ${write.stderr.trim()}`);
  return true;
}

/**
 * Make the sandbox Chromium present itself consistently, so sites do not take it
 * for a bot: the image spoofs a Mac user agent on a Linux browser (the page reads
 * `Linux x86_64` and the client hints disagree with the UA), pins a Singapore time
 * zone behind a US address, turns the GPU off so WebGL is missing, and runs with
 * site isolation off, which stalls Cloudflare's challenge. The image
 * rewrites the browser config on every container start, so this runs whenever the
 * sandbox comes up: it keeps Chromium's own (Linux) user agent, uses `timezone`,
 * enables WebGL (software rendering, left to ANGLE's own choice: forcing SwiftShader
 * also stalls Cloudflare), restores site isolation and sends the TLS extension
 * current Chrome sends; a running Chromium that still carries the
 * old identity is stopped gracefully and the image's supervisor starts it again
 * with the new config. `build` is the browser to run (a newer build from
 * `ensureBrowserBuild`, or null for the image's own); before a running profile first moves
 * to another binary it is archived to `backupPath`, since a newer Chromium
 * upgrades the profile in a way the old one cannot open. Returns true when
 * Chromium was restarted.
 */
export async function alignBrowserIdentity(
  ctx: ContainerContext,
  timezone: string,
  build: { binary: string; libraryPath: string } | null = null,
  backupPath = path.posix.join(ctx.cfg.sandbox.containerCodexHome, "pa-browser", "profile-before-browser-change.tgz"),
): Promise<boolean> {
  const { box } = ctx;
  const script = `
import json, os, shlex, signal, socket, sys, tarfile
path = '/var/run/gem/browser-supervisor.json'
if not os.path.exists(path): print('absent'); raise SystemExit(0)
config = json.load(open(path))
browser = config.get('browser') or {}
tz, binary, libs, backup = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
# Cloudflare's challenge stalls with ANGLE forced onto SwiftShader or with site isolation off.
DROP = ('--disable-gpu', '--use-angle=swiftshader', '--disable-site-isolation-trials')
# The TLS extension current Chrome on Linux sends; without it eBay refuses the handshake.
PAD = 'AddTLSServerHandshakePadding'
# A page a tab navigated away from stays alive in the back/forward cache, its ad
# iframes' processes and all; agents hop sites in one tab and never go back.
NO_BFCACHE = 'BackForwardCache'
old = list(browser.get('args') or [])
old_binary = browser.get('binary')
args, zoned, featured, disabled = [], False, False, False
for a in old:
    if a.startswith('--user-agent=') or a in DROP: continue
    if a.startswith('--time-zone-for-testing='):
        if zoned: continue
        a, zoned = '--time-zone-for-testing=' + tz, True
    if a.startswith('--enable-features='):
        feats = [f for f in a.split('=', 1)[1].split(',') if f]
        if PAD not in feats: feats.append(PAD)
        a, featured = '--enable-features=' + ','.join(feats), True
    if a.startswith('--disable-features='):
        feats = [f for f in a.split('=', 1)[1].split(',') if f]
        if NO_BFCACHE not in feats: feats.append(NO_BFCACHE)
        a, disabled = '--disable-features=' + ','.join(feats), True
    args.append(a)
if not zoned: args.append('--time-zone-for-testing=' + tz)
if not featured: args.append('--enable-features=' + PAD)
if not disabled: args.append('--disable-features=' + NO_BFCACHE)
for flag in ('--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'):
    if flag not in args: args.append(flag)
env = dict(browser.get('env') or {})
env['TZ'] = tz
if libs: env['LD_LIBRARY_PATH'] = libs
else: env.pop('LD_LIBRARY_PATH', None)
if args != old or env != (browser.get('env') or {}) or old_binary != binary:
    browser['args'] = args
    browser['env'] = env
    browser['binary'] = binary
    config['browser'] = browser
    with open(path + '.tmp', 'w') as f: json.dump(config, f, indent=2)
    os.chmod(path + '.tmp', 0o644)
    os.replace(path + '.tmp', path)
# Chrome-branded builds read managed policies from their own directory.
try:
    if not os.path.lexists('/etc/opt/chrome/policies') and os.path.isdir('/etc/chromium/policies'):
        os.makedirs('/etc/opt/chrome', exist_ok=True)
        os.symlink('/etc/chromium/policies', '/etc/opt/chrome/policies')
except OSError:
    pass
# Restart only a running Chromium that still carries the old identity or binary.
profile = browser.get('user_data_dir')
def configured_executable(entry):
    resolved = os.path.realpath(entry)
    # The Intel deployment's root-owned launcher exports its native libraries
    # and execs Chromium. Its path never appears in Chromium's argv. Read only
    # this simple launcher shape; do not run a shell or guess unknown scripts.
    try:
        info = os.stat(resolved)
        if info.st_uid != 0 or info.st_mode & 0o022: return resolved
        with open(resolved, 'rb') as f: raw = f.read(4097)
        if len(raw) > 4096 or not raw.startswith(b'#!/bin/sh\\n'): return resolved
        lines = [line.strip() for line in raw.decode().splitlines() if line.strip()]
        if len(lines) != 3 or not lines[1].startswith('export LD_LIBRARY_PATH='): return resolved
        command = shlex.split(lines[2])
        if len(command) != 3 or command[0] != 'exec' or command[2] != '$@' or not os.path.isabs(command[1]): return resolved
        target = os.path.realpath(command[1])
        info = os.stat(target)
        if info.st_uid == 0 and not info.st_mode & 0o022: return target
    except (OSError, UnicodeError, ValueError):
        pass
    return resolved
want = configured_executable(binary)
stale, moving = [], False
# A profile carried over from a recreated container still holds that container's
# lock (<hostname>-<pid>); Chromium then refuses it as in use on another computer
# and never opens CDP. Only this container mounts the profile, so the lock is dead.
foreign = False
if profile:
    try:
        holder = os.readlink(os.path.join(profile, 'SingletonLock'))
    except OSError:
        holder = None
    if holder and holder.rsplit('-', 1)[0] != socket.gethostname():
        foreign = True
        for name in ('SingletonLock', 'SingletonCookie', 'SingletonSocket'):
            try: os.unlink(os.path.join(profile, name))
            except OSError: pass
for pid in (os.listdir('/proc') if os.path.isdir('/proc') else []):
    if not pid.isdigit(): continue
    try: raw = open('/proc/%s/cmdline' % pid, 'rb').read()
    except OSError: continue
    # Chromium may rewrite its argv into one space-joined string.
    cmd = [x for x in raw.split(b'\\0') if x]
    if len(cmd) == 1: cmd = cmd[0].split(b' ')
    if not cmd or os.path.basename(cmd[0]) not in (b'chrome', b'chromium') or any(x.startswith(b'--type=') for x in cmd): continue
    if not profile or ('--user-data-dir=' + profile).encode() not in cmd: continue
    other = os.path.realpath(cmd[0].decode()) != want
    moving = moving or other
    padded = any(x.startswith(b'--enable-features=') and PAD.encode() in x.split(b'=', 1)[1].split(b',') for x in cmd)
    cached = not any(x.startswith(b'--disable-features=') and NO_BFCACHE.encode() in x.split(b'=', 1)[1].split(b',') for x in cmd)
    if foreign or other or not padded or cached or any(x.startswith(b'--user-agent=') or x.decode() in DROP for x in cmd) or (b'--time-zone-for-testing=' + tz.encode()) not in cmd:
        stale.append(int(pid))
if moving and not os.path.exists(backup):
    os.makedirs(os.path.dirname(backup), exist_ok=True)
    skip = ('Singleton', 'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache')
    with tarfile.open(backup + '.tmp', 'w:gz') as tar:
        tar.add(profile, arcname='browser', filter=lambda t: None if os.path.basename(t.name).startswith(skip) else t)
    os.chmod(backup + '.tmp', 0o600)
    os.replace(backup + '.tmp', backup)
for pid in stale: os.kill(pid, signal.SIGTERM)
print('restarted' if stale else 'same')
`;
  const result = await box.execInSandbox(
    ["python3", "-c", script, timezone, build?.binary ?? IMAGE_BROWSER, build?.libraryPath ?? "", backupPath],
    { user: "root", timeoutMs: 120_000 },
  );
  if (result.code !== 0)
    throw new Error(`Cannot align the sandbox browser: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout.trim() === "restarted";
}
