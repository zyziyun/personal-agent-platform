#!/usr/bin/env python3
"""pa-share: publish and manage sharepages (public pages and mini apps with data), managed by Personal Agent."""
import argparse, base64, fcntl, importlib.util, json, os, re, shutil, signal, sys, time, urllib.error, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
RENDERER = os.path.join(os.path.dirname(HERE), "pa-graphic", "pa-render.py")
# A cover is the page as a phone shows it on arrival: 480 x 640 CSS pixels at twice the density.
COVER_W, COVER_H, COVER_SCALE = 480, 640, 2
# The service keeps covers up to 1.5 MB; a picture-heavy page is captured again at lower quality until it fits.
COVER_MAX, COVER_QUALITIES = 1400 * 1024, (78, 62, 48, 36)
# A page that takes longer than this is given up (and its browser closed), so a run never hangs.
COVER_PAGE_SECONDS = int(os.environ.get("PA_SHARE_COVER_SECONDS") or 60)
CONFIG = os.path.join(HERE, "config.json")
SDK = os.path.join(HERE, "sharepage-sdk.js")
SDK_NAME = "sharepage-sdk.js"
STYLE = os.path.join(HERE, "sharepage-style.css")
STYLE_NAME = "sharepage-style.css"
PALETTES = ("indigo", "amber", "harbor", "plum", "pine", "ink")
NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
TABLE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}[a-z0-9]$")
MAX_FILES, MAX_BYTES = 200, 20 * 1024 * 1024
SHARE_ROOT = "/home/gem/workspace/share"
# What a page folder came from: its name and the version it holds; for someone else's page, also its API and token.
STATE = ".sharepage.json"
PERMISSIONS = ["private", "read-public", "public", "signed-in", "per-user"]
# Over HTTPS (plain HTTP only to this machine itself).
API_URL = re.compile(r"^(?:https://[^/@]+|http://(?:127\.0\.0\.1|localhost)(?::\d+)?)/u/([A-Za-z0-9_-]{2,40})/share/([a-z0-9][a-z0-9-]{0,62})/\.api/?$")
# Set when working on another account's sharepage through its collaborator API (--api / --remote).
REMOTE = None


def fail(message):
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    sys.exit(1)


def out(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


class CallError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A remote page's API is answered where it is: a redirect would carry the token elsewhere."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "redirects are not followed", headers, fp)


OPENER = urllib.request.build_opener(NoRedirect)


def call(method, path, body=None, soft=False, text=False):
    """One request to the share service (or a remote page's API); a failure ends the command, or with soft raises CallError."""
    def error(message):
        if soft:
            raise CallError(message)
        fail(message)
    if REMOTE:
        # The API serves one page: /pages/<that page>[/...] is the API itself, /pages a list of it alone.
        if path == "/pages":
            return {"pages": [call(method, "/pages/" + REMOTE["name"], body, soft)]}
        m = re.match(r"^/pages/([^/?]+)(.*)$", path)
        if not m or m.group(1) != REMOTE["name"]:
            error("This collaborator token works on %s's page %s only" % (REMOTE["owner"], REMOTE["name"]))
        url, token = REMOTE["api"] + m.group(2), REMOTE["token"]
    else:
        try:
            with open(CONFIG) as f:
                cfg = json.load(f)
        except OSError:
            error("Sharing is not enabled: missing " + CONFIG)
        url, token = cfg["endpoint"] + path, cfg["token"]
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method,
                                 # Its own name: CDNs in front of a page refuse urllib's default one.
                                 headers={"authorization": "Bearer " + token, "content-type": "application/json", "user-agent": "pa-share/1 (Personal Agent)"})
    try:
        with (OPENER.open(req, timeout=120) if REMOTE else urllib.request.urlopen(req, timeout=120)) as res:
            raw = res.read()
            if text:
                return raw.decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        try:
            reply = json.loads(err.read())
            message = reply.get("message") or reply.get("error") or "HTTP %d" % err.code
        except ValueError:
            message = "HTTP %d" % err.code
        error(message)
    except OSError as err:
        error("Cannot connect to the share service: %s" % err)


def page_name(name):
    if not NAME.match(name):
        fail("Invalid page name: " + name)
    return name


def table_name(name):
    if not TABLE.match(name):
        fail("Invalid table name (2-64 lowercase letters, digits, - or _): " + name)
    return name


def q(text):
    return urllib.parse.quote(text, safe="")


def json_arg(text):
    """A JSON value given inline, or @path to read it from a file."""
    try:
        if text.startswith("@"):
            with open(text[1:]) as f:
                return json.load(f)
        return json.loads(text)
    except (OSError, ValueError) as err:
        fail("Not valid JSON (%s): %s" % (err, text[:100]))


def read_state(root):
    try:
        with open(os.path.join(root, STATE)) as f:
            state = json.load(f)
        return state if isinstance(state, dict) and NAME.match(str(state.get("name", ""))) else None
    except (OSError, ValueError):
        return None


def write_state(root, state):
    """Remember in the folder (a dot-file: never published) which page and version it holds."""
    path = os.path.join(root, STATE)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(state, f, indent=2)


def use_remote(api, token):
    """Work on another account's page through the collaborator API its owner invited you to."""
    global REMOTE
    m = API_URL.match(api or "")
    if not m:
        fail("Not a sharepage collaborator API (https://<host>/u/<user>/share/<page>/.api): %s" % api)
    if not token:
        fail("The collaborator token is missing: pass --token (or set SHAREPAGE_TOKEN)")
    REMOTE = {"api": api.rstrip("/"), "token": token, "owner": m.group(1), "name": m.group(2)}


def copy_sdk(root):
    if not os.path.isfile(SDK):
        fail("The sharepage SDK is missing: " + SDK)
    shutil.copyfile(SDK, os.path.join(root, SDK_NAME))


# The publish check: what a visitor's browser ran into on the live page, from the same load as its cover.
CHECK_LIST_MAX, CHECK_TEXT_MAX = 10, 200
# At most this many error answers of the page's own data paths are read, each small and quick, to name their error code.
CHECK_BODY_MAX, CHECK_BODIES, CHECK_BODY_SECONDS = 4096, 5, 3
# Marks the expression for stand-ins in tests: whether the first screen shows anything at all (text, a picture, a form control or a frame).
HAS_CONTENT_JS = "/* sharepage-check:has-content */ !!document.body && (document.body.innerText.trim() !== '' || !!document.querySelector('img, canvas, svg, video, picture, input, textarea, select, button, iframe'))"


def keep_event(msg):
    """The DevTools events the check reads; the rest (data received, extra info, page events) are not kept."""
    method, params = msg.get("method"), msg.get("params") or {}
    if method in ("Runtime.exceptionThrown", "Network.requestWillBeSent", "Network.loadingFailed"):
        return True
    if method == "Runtime.consoleAPICalled":
        return params.get("type") == "error"
    if method == "Log.entryAdded":
        return (params.get("entry") or {}).get("level") == "error"
    if method == "Network.responseReceived":
        status = (params.get("response") or {}).get("status")
        return isinstance(status, (int, float)) and status >= 400
    return False


def page_root(page_url):
    base = page_url.split("#")[0].split("?")[0]
    return base[:base.rfind("/") + 1]


def where_in(root, url):
    """A file of the page by its path, anywhere else by its host alone; None for data:, blob: and the like."""
    url = url or ""
    if root and url.startswith(root):
        return url[len(root):].split("?")[0].split("#")[0] or "index.html"
    parts = urllib.parse.urlsplit(url)
    if parts.scheme in ("http", "https") and parts.hostname:
        return parts.hostname
    return None


def cdn_added(url):
    """What the CDN in front puts into every page (Cloudflare's /cdn-cgi/ beacon and prefetch rules), not the page's own doing."""
    parts = urllib.parse.urlsplit(url or "")
    return parts.path.startswith("/cdn-cgi/") or parts.hostname == "static.cloudflareinsights.com"


def own_data(path):
    return path in (".data", ".ai", ".decide", ".auth") or path.startswith(".data/") or path.startswith(".auth/")


def fetch_bodies(page, events, page_url):
    """The error answers of the page's own data paths (small JSON), by request id."""
    root, bodies = page_root(page_url), {}
    for e in events:
        if len(bodies) >= CHECK_BODIES:
            break
        if e.get("method") != "Network.responseReceived":
            continue
        params = e.get("params") or {}
        rid, path = params.get("requestId"), where_in(root, (params.get("response") or {}).get("url"))
        if not rid or rid in bodies or path is None or not own_data(path):
            continue
        try:
            got = page.call("Network.getResponseBody", {"requestId": rid}, session=True, timeout=CHECK_BODY_SECONDS)
        except TimeoutError:
            raise
        except Exception:
            continue
        text = got.get("body")
        if got.get("base64Encoded") or not isinstance(text, str) or len(text) > CHECK_BODY_MAX:
            continue
        bodies[rid] = text
    return bodies


def page_health(events, bodies, page_url, has_content):
    """The check from the page's events: script errors, failed requests (expected ones apart) and a blank first screen."""
    root = page_root(page_url)
    def cut(value):
        return value[:CHECK_TEXT_MAX] if isinstance(value, str) else value
    def where(url):
        return where_in(root, url)
    def located(entry, url, line=None):
        place = where(url) if url else None
        if place is not None:
            entry["where"] = cut(place if line is None else "%s:%d" % (place, line + 1))
        return entry
    requests, errors, failed, expected = {}, [], [], []
    for e in events:
        method, p = e.get("method"), e.get("params") or {}
        if method == "Network.requestWillBeSent":
            req = p.get("request") or {}
            requests[p.get("requestId")] = (req.get("method") or "GET", req.get("url") or "")
        elif method in ("Network.responseReceived", "Network.loadingFailed"):
            rid = p.get("requestId")
            if rid not in requests:
                continue
            verb, url = requests[rid]
            path = where(url)
            if path is None or urllib.parse.urlsplit(url).path == "/favicon.ico" or cdn_added(url):
                continue
            if method == "Network.responseReceived":
                entry = {"method": cut(verb), "url": cut(path), "status": (p.get("response") or {}).get("status")}
                code = None
                if own_data(path) and rid in bodies:
                    try:
                        reply = json.loads(bodies[rid])
                    except ValueError:
                        reply = None
                    if isinstance(reply, dict) and isinstance(reply.get("error"), str):
                        code = entry["code"] = cut(reply["error"])
                (expected if code in ("SIGN_IN_REQUIRED", "RECORD_NOT_FOUND") else failed).append(entry)
            else:
                if p.get("canceled") or p.get("errorText") == "net::ERR_ABORTED":
                    continue
                reason = "blocked:%s" % p["blockedReason"] if p.get("blockedReason") else p.get("errorText")
                failed.append({"method": cut(verb), "url": cut(path), "status": None, "reason": cut(reason)})
        elif method == "Runtime.exceptionThrown":
            d = p.get("exceptionDetails") or {}
            description = (d.get("exception") or {}).get("description")
            message = description.split("\n")[0] if isinstance(description, str) and description else d.get("text")
            if not cdn_added(d.get("url")):
                errors.append(located({"kind": "exception", "message": cut(message or "")}, d.get("url"), d.get("lineNumber") or 0))
        elif method == "Runtime.consoleAPICalled":
            first = (p.get("args") or [{}])[0]
            value = first.get("value")
            message = value if isinstance(value, str) else first.get("description") or json.dumps(value)
            errors.append({"kind": "console", "message": cut(message)})
        elif method == "Log.entryAdded":
            entry = p.get("entry") or {}
            # The CDN's own requests fail against the page's opaque origin; their CORS lines name the /cdn-cgi/ address.
            if entry.get("source") != "network" and "/cdn-cgi/" not in (entry.get("text") or "") and not cdn_added(entry.get("url")):
                errors.append(located({"kind": "log", "message": cut(entry.get("text") or "")}, entry.get("url")))
    omitted = sum(max(0, len(items) - CHECK_LIST_MAX) for items in (errors, failed, expected))
    blank = not has_content
    health = {"ok": not errors and not failed and not blank, "errors": errors[:CHECK_LIST_MAX], "failedRequests": failed[:CHECK_LIST_MAX],
              "expected": expected[:CHECK_LIST_MAX], "blank": blank}
    if omitted:
        health["omitted"] = omitted
    return health


class Covers:
    """Covers from one headless Chromium (started on first use), each the published page as a visitor sees it, data loaded."""

    def __init__(self):
        self.page = None
        # The publish check of the page rendered last (None until its events were read).
        self.health = None

    def render(self, url):
        self.health = None
        if self.page is None:
            spec = importlib.util.spec_from_file_location("pa_render", RENDERER)
            if spec is None or not os.path.isfile(RENDERER):
                raise RuntimeError("the renderer is missing: " + RENDERER)
            render = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(render)
            self.page = render.Page(COVER_W, COVER_SCALE)
            self.page.metrics(COVER_H)
            # What the visitor's browser runs into, for the publish check.
            self.page.keep = keep_event
            for domain in ("Runtime", "Log", "Network"):
                self.page.call(domain + ".enable", session=True)
        page = self.page
        # Events of the page before belong to that page: leave it (its timers and requests end with its document),
        # read on until a blank one answers, so what it sent until then is in hand, and drop all of it.
        page.call("Page.navigate", {"url": "about:blank"}, session=True)
        deadline = time.time() + 5
        while time.time() < deadline and page.evaluate("location.href") != "about:blank":
            time.sleep(0.05)
        page.drain()
        page.call("Page.navigate", {"url": url}, session=True)
        # Until the new document has loaded (at most 20 s), then its fonts and pictures (at most 8 s),
        # then a moment for the data it fetches to arrive and draw.
        deadline = time.time() + 20
        target = json.dumps(url.split("#")[0])
        while time.time() < deadline and not page.evaluate("document.readyState === 'complete' && location.href.split('#')[0] === %s" % target):
            time.sleep(0.25)
        page.evaluate("""Promise.race([document.fonts.ready.then(() => Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(d => {i.onload = i.onerror = d;})))), new Promise(r => setTimeout(r, 8000))]).then(() => new Promise(r => setTimeout(r, 1500)))""")
        page.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        try:
            has_content = bool(page.evaluate(HAS_CONTENT_JS))
        except TimeoutError:
            raise
        except Exception:
            # Unknown is not reported as blank.
            has_content = True
        events = page.drain()
        self.health = page_health(events, fetch_bodies(page, events, url), url, has_content)
        for quality in COVER_QUALITIES:
            data = page.call("Page.captureScreenshot", {"format": "jpeg", "quality": quality, "captureBeyondViewport": False,
                                                        "clip": {"x": 0, "y": 0, "width": COVER_W, "height": COVER_H, "scale": 1}}, session=True)["data"]
            if len(data) * 3 // 4 <= COVER_MAX:
                return data
        raise RuntimeError("the cover is too large even at the lowest quality")

    def make(self, name, url):
        """Render and keep a page's cover; a failure is reported, never fatal."""
        def give_up(signum, frame):
            raise TimeoutError("the page took longer than %d s" % COVER_PAGE_SECONDS)
        previous = signal.signal(signal.SIGALRM, give_up)
        signal.alarm(COVER_PAGE_SECONDS)
        try:
            data = self.render(url)
            signal.alarm(0)
            return {"cover": call("POST", "/pages/%s/cover" % name, {"data": data}, soft=True)["cover"], "check": self.health}
        except Exception as err:
            # The browser may be what failed: start a new one for the next page.
            signal.alarm(0)
            self.close()
            failed = {"coverError": str(err)[:200]}
            if self.health is not None:
                failed["check"] = self.health
            return failed
        finally:
            signal.signal(signal.SIGALRM, previous)

    def close(self):
        if self.page is not None:
            try:
                self.page.close()
            finally:
                self.page = None


def collect(root):
    files, total = [], 0
    for base, dirs, names in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for name in sorted(names):
            if name.startswith("."):
                continue
            full = os.path.join(base, name)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            with open(full, "rb") as f:
                data = f.read()
            total += len(data)
            files.append({"path": rel, "data": base64.b64encode(data).decode()})
    if not any(f["path"] == "index.html" for f in files):
        fail("No index.html in the directory: " + root)
    if len(files) > MAX_FILES:
        fail("%d files exceeds the limit of %d" % (len(files), MAX_FILES))
    if total > MAX_BYTES:
        fail("Total size %.1f MB exceeds the 20 MB limit" % (total / 1024 / 1024))
    return files


def data_command(args):
    page = page_name(args.page)
    if REMOTE and page != REMOTE["name"]:
        fail("This collaborator token works on %s's page %s only" % (REMOTE["owner"], REMOTE["name"]))
    base = "/pages/%s/data" % page
    c = args.data_cmd
    if c == "tables":
        return out(call("GET", base))
    tbl = "/" + q(table_name(args.table))
    if c == "create":
        return out(call("POST", base, {"name": args.table, "permission": args.permission}))
    if c == "permission":
        return out(call("PATCH", base + tbl, {"permission": args.permission}))
    if c == "drop":
        call("DELETE", base + tbl)
        return out({"ok": True, "dropped": args.table})
    if c == "list":
        if args.all:
            records, after = [], None
            while True:
                page_ = call("GET", base + tbl + "?limit=500" + ("&after=" + q(after) if after else ""))
                records += page_["records"]
                after = page_.get("nextCursor")
                if not after:
                    return out({"records": records, "count": len(records)})
        query = "?limit=%d" % args.limit + ("&after=" + q(args.after) if args.after else "")
        return out(call("GET", base + tbl + query))
    if c == "export":
        data = call("GET", base + tbl + "?export=1")
        if args.out:
            with open(args.out, "w") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            return out({"ok": True, "file": args.out, "records": len(data["records"])})
        return out(data)
    if c == "import":
        data = json_arg("@" + args.file)
        records = data.get("records", data) if isinstance(data, dict) else None
        if not isinstance(records, dict):
            fail("The file must hold an object of key: value (or an export with \"records\")")
        return out(call("PUT", base + tbl, {"records": records}))
    if c == "add":
        return out(call("POST", base + tbl, {"value": json_arg(args.value)}))
    rec = base + tbl + "/" + q(args.key)
    if c == "get":
        return out(call("GET", rec))
    if c == "put":
        return out(call("PUT", rec, {"value": json_arg(args.value)}))
    if c == "patch":
        return out(call("PATCH", rec, {"value": json_arg(args.value)}))
    if c == "incr":
        return out(call("POST", rec + "/incr", {"field": args.field, "by": args.by}))
    if c == "delete":
        call("DELETE", rec)
        return out({"ok": True, "deleted": args.key})


def main():
    parser = argparse.ArgumentParser(prog="pa-share", description="Publish and manage sharepages: public pages and mini apps with data of their own. Publishing again under the same name updates a page and keeps its link.")
    parser.add_argument("--api", default=os.environ.get("SHAREPAGE_API"), help="Work on someone else's sharepage through the collaborator API they invited you to")
    parser.add_argument("--token", default=os.environ.get("SHAREPAGE_TOKEN"), help="The collaborator token that came with the invitation")
    parser.add_argument("--remote", metavar="DIR", help="Work on the page a folder was pulled from with --api (it remembers the API and token)")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("publish", help="Publish or update a page")
    p.add_argument("dir", help="Page directory; must contain index.html")
    p.add_argument("--name", help="Page name (lowercase letters, digits, hyphens); defaults to the directory name")
    p.add_argument("--title", help="Page title (used in the list)")
    p.add_argument("--no-cover", action="store_true", help="Do not render a cover picture after publishing")
    p.add_argument("--force", action="store_true", help="Replace the page even if it changed since this folder's version (your own pages only)")
    sub.add_parser("info", help="The instructions and facts of the page a collaborator token works on (with --api or --remote)")
    iv = sub.add_parser("invite", help="Let someone else's agent maintain one of your pages: prints an invitation (API and token) to give them")
    iv.add_argument("name")
    iv.add_argument("--label", required=True, help="Whose agent it is for, e.g. \"Rui's agent\"")
    sub.add_parser("collaborators", help="The collaborators of one of your pages").add_argument("name")
    rv = sub.add_parser("revoke", help="Remove a collaborator: their token stops working at once")
    rv.add_argument("name")
    rv.add_argument("id")
    sub.add_parser("versions", help="Earlier versions of one of your pages, newest first").add_argument("name")
    rs = sub.add_parser("restore", help="Make an earlier version the live page again (files only; data stays as it is)")
    rs.add_argument("name")
    rs.add_argument("at", help="The version's at, from versions")
    si = sub.add_parser("sign-in", help="A link that opens one of your pages in this sandbox's browser signed in as this account (and keeps that browser signed in to your pages)")
    si.add_argument("name")
    si.add_argument("--return", dest="back", help="A path inside the page to land on, e.g. app.html?tab=food")
    sub.add_parser("list", help="List published pages with their data tables")
    cv = sub.add_parser("cover", help="Render a page's cover picture again (the console shows it on the page's icon and cards)")
    cv.add_argument("name", nargs="?")
    cv.add_argument("--missing", action="store_true", help="Every page that has no cover yet")
    d = sub.add_parser("delete", help="Delete a page and all its data (its link stops working immediately)")
    d.add_argument("name")
    pl = sub.add_parser("pull", help="Download a published page's files to work on it again")
    pl.add_argument("name", nargs="?", help="The page (with --api: the API's page)")
    pl.add_argument("--dir", help="Where to put it (default %s/<name>, or %s/remote/<owner>/<name> for someone else's page)" % (SHARE_ROOT, SHARE_ROOT))
    pl.add_argument("--force", action="store_true", help="Replace the directory if it already has files")
    s = sub.add_parser("sdk", help="Copy the sharepage SDK into a page directory as " + SDK_NAME)
    s.add_argument("dir")
    st = sub.add_parser("style", help="Copy the starter stylesheet (Personal Agent's look, a choice of palettes) into a page directory as " + STYLE_NAME)
    st.add_argument("dir")
    st.add_argument("--palette", default="indigo", choices=PALETTES, help="The accent: indigo (default, the console's own), amber, harbor, plum, pine, ink")

    data = sub.add_parser("data", help="A page's data tables (you act as the page's owner)")
    dsub = data.add_subparsers(dest="data_cmd", required=True)
    def cmd(name, help_, *extra):
        c = dsub.add_parser(name, help=help_)
        c.add_argument("page")
        for e in extra:
            c.add_argument(e)
        return c
    cmd("tables", "List the page's tables")
    cmd("create", "Create a table", "table").add_argument("--permission", default="private", choices=PERMISSIONS)
    cmd("permission", "Change who may read and write a table", "table").add_argument("permission", choices=PERMISSIONS)
    cmd("drop", "Delete a table and all its records", "table")
    lc = cmd("list", "List records in insertion order", "table")
    lc.add_argument("--limit", type=int, default=100)
    lc.add_argument("--after", help="Continue after this key (the previous page's nextCursor)")
    lc.add_argument("--all", action="store_true", help="Every record")
    cmd("get", "Read one record", "table", "key")
    cmd("put", "Write a record whole (JSON, or @file)", "table", "key", "value")
    cmd("patch", "Merge an object into a record (JSON, or @file)", "table", "key", "value")
    cmd("add", "Add a record under a new key (JSON, or @file)", "table", "value")
    ic = cmd("incr", "Add to a number field atomically", "table", "key", "field")
    ic.add_argument("--by", type=float, default=1)
    cmd("delete", "Delete a record", "table", "key")
    cmd("export", "The whole table as {key: value}", "table").add_argument("--out", help="Write to this file instead")
    cmd("import", "Upsert records from a JSON file of {key: value}", "table", "file")
    args = parser.parse_args()

    if args.remote:
        state = read_state(os.path.abspath(args.remote))
        if not state or not state.get("api"):
            fail("%s was not pulled from someone else's sharepage (no %s with an API)" % (args.remote, STATE))
        use_remote(state["api"], state.get("token"))
    elif args.api:
        use_remote(args.api, args.token)
    elif args.cmd == "publish":
        # A folder pulled from someone else's page publishes back to it.
        state = read_state(os.path.abspath(args.dir))
        if state and state.get("api"):
            use_remote(state["api"], state.get("token"))
    if REMOTE and args.cmd in ("delete", "invite", "collaborators", "revoke", "versions", "restore", "sign-in"):
        fail("Only the page's owner can do this; a collaborator token cannot")

    if args.cmd == "list":
        out(call("GET", "/pages"))
    elif args.cmd == "info":
        if not REMOTE:
            fail("info describes a page you were invited to: pass --api and --token (or --remote <folder>)")
        print(call("GET", "/pages/%s/prompt" % REMOTE["name"], text=True))
    elif args.cmd == "invite":
        invited = call("POST", "/pages/%s/collaborators" % page_name(args.name), {"label": args.label})
        out({"ok": True, "id": invited["id"], "label": invited["label"], "api": invited["api"], "invitation": invited["invitation"]})
    elif args.cmd == "collaborators":
        out(call("GET", "/pages/%s/collaborators" % page_name(args.name)))
    elif args.cmd == "sign-in":
        r = call("POST", "/pages/%s/sign-in" % page_name(args.name), {"return": args.back or ""})
        out({"url": r["url"], "next": "open this url in the browser within 2 minutes; it lands on the page signed in"})
    elif args.cmd == "revoke":
        call("DELETE", "/pages/%s/collaborators/%s" % (page_name(args.name), q(args.id)))
        out({"ok": True, "revoked": args.id})
    elif args.cmd == "versions":
        r = call("GET", "/pages/%s/versions" % page_name(args.name))
        for v in r.get("versions", []):
            v["published"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(v["at"] / 1000))
        out(r)
    elif args.cmd == "restore":
        name = page_name(args.name)
        if not args.at.isdigit():
            fail("Not a version: %s (use an at from: versions %s)" % (args.at, name))
        page = call("POST", "/pages/%s/versions/%s/restore" % (name, args.at), {})
        # The folder keeps the version it holds: publishing it now would fail with a version conflict, not undo the restore.
        out(dict(page, ok=True, next="pull %s --force before changing this page again: your local folder still holds the version that was replaced" % name))
    elif args.cmd == "delete":
        call("DELETE", "/pages/" + page_name(args.name))
        out({"ok": True, "deleted": args.name})
    elif args.cmd == "data":
        data_command(args)
    elif args.cmd == "cover":
        pages = call("GET", "/pages")["pages"]
        if args.missing:
            # An offline page answers visitors 404: a picture of that would not be its cover.
            chosen = [p for p in pages if not p.get("cover") and not p.get("offlineAt")]
        elif args.name:
            chosen = [p for p in pages if p["name"] == page_name(args.name)]
            if not chosen:
                fail("The page does not exist: " + args.name)
            if chosen[0].get("offlineAt"):
                fail("The page is offline (the user took it down in the console), so there is nothing to render; only the user can put it back online there")
        else:
            fail("Name a page, or pass --missing")
        if args.missing:
            # One backfill at a time: a sandbox started twice in a row does not render everything twice.
            lock = open("/tmp/pa-share-cover.lock", "w")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return out({"ok": True, "covers": [], "skipped": "another cover run is in progress"})
        covers = Covers()
        try:
            out({"ok": True, "covers": [dict(name=p["name"], **covers.make(p["name"], p["url"])) for p in chosen]})
        finally:
            covers.close()
    elif args.cmd == "sdk":
        root = os.path.abspath(args.dir)
        os.makedirs(root, exist_ok=True)
        copy_sdk(root)
        out({"ok": True, "file": os.path.join(root, SDK_NAME), "script": '<script src="%s"></script>' % SDK_NAME})
    elif args.cmd == "style":
        if not os.path.isfile(STYLE):
            fail("The starter stylesheet is missing: " + STYLE)
        root = os.path.abspath(args.dir)
        os.makedirs(root, exist_ok=True)
        shutil.copyfile(STYLE, os.path.join(root, STYLE_NAME))
        out({"ok": True, "file": os.path.join(root, STYLE_NAME), "link": '<link rel="stylesheet" href="%s">' % STYLE_NAME,
             "html": '<html lang="zh-CN" data-palette="%s">' % args.palette})
    elif args.cmd == "pull":
        if REMOTE and args.name and args.name != REMOTE["name"]:
            fail("This collaborator token works on %s's page %s only" % (REMOTE["owner"], REMOTE["name"]))
        if not REMOTE and not args.name:
            fail("Name the page to pull")
        name = page_name(REMOTE["name"] if REMOTE else args.name)
        default = os.path.join(SHARE_ROOT, "remote", REMOTE["owner"], name) if REMOTE else os.path.join(SHARE_ROOT, name)
        root = os.path.abspath(args.dir or default)
        page = call("GET", "/pages/%s/files" % name)
        if os.path.isdir(root) and os.listdir(root) and not args.force:
            fail("%s already has files; edit them there, or pass --force to replace them with the published version" % root)
        if os.path.isdir(root):
            shutil.rmtree(root)
        for f in page["files"]:
            parts = str(f.get("path", "")).split("/")
            # Paths come from the server; only plain segments below the folder are written.
            if any(not p or p.startswith(".") or "\\" in p or "\x00" in p for p in parts):
                fail("Refusing a file path from the server: %s" % str(f.get("path"))[:100])
            full = os.path.join(root, *parts)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "wb") as fh:
                fh.write(base64.b64decode(f["data"]))
        os.makedirs(root, exist_ok=True)
        write_state(root, dict({"name": name, "updatedAt": page.get("updatedAt")}, **({"api": REMOTE["api"], "token": REMOTE["token"], "owner": REMOTE["owner"]} if REMOTE else {})))
        result = {"ok": True, "dir": root, "files": len(page["files"]), "updatedAt": page.get("updatedAt")}
        if any(f["path"] == "AGENTS.md" for f in page["files"]):
            result["guide"] = os.path.join(root, "AGENTS.md")
        out(result)
    else:
        root = os.path.abspath(args.dir)
        if not os.path.isdir(root):
            fail("Not a directory: " + root)
        state = read_state(root)
        if REMOTE:
            if args.name and args.name != REMOTE["name"]:
                fail("This collaborator token works on %s's page %s only" % (REMOTE["owner"], REMOTE["name"]))
            if args.force:
                fail("--force is for your own pages; pull the page again and redo your change instead")
            name = REMOTE["name"]
        else:
            # The name comes from the folder, never from its state: a copied folder becomes a page of its own.
            name = args.name or re.sub(r"[^a-z0-9-]+", "-", os.path.basename(root).lower()).strip("-")[:63]
        if not NAME.match(name):
            fail("Invalid page name; use --name to give a name made of lowercase letters, digits and hyphens")
        # A page that uses the SDK gets the current one.
        if os.path.isfile(os.path.join(root, SDK_NAME)):
            copy_sdk(root)
        body = {"files": collect(root)}
        if args.title:
            body["title"] = args.title
        # The version this folder holds: the page is replaced only if nobody published since.
        if state and state.get("name") == name and isinstance(state.get("updatedAt"), (int, float)):
            body["baseUpdatedAt"] = state["updatedAt"]
        if args.force:
            body["force"] = True
        page = call("POST", "/pages/" + name, body)
        write_state(root, dict(state if state and state.get("name") == name else {}, name=name, updatedAt=page["updatedAt"], **({"api": REMOTE["api"], "token": REMOTE["token"], "owner": REMOTE["owner"]} if REMOTE else {})))
        page["ok"] = True
        if page.get("offlineAt"):
            page["offline"] = "Published, but the page stays offline: the user took it down in the console, so its link answers 404 and no cover or check was made. Tell the user; only they can put it back online, in the console."
        elif not args.no_cover:
            covers = Covers()
            try:
                page.update(covers.make(name, page["url"]))
            finally:
                covers.close()
        out(page)


if __name__ == "__main__":
    main()
