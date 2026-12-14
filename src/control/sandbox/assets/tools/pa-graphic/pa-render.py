#!/usr/bin/env python3
"""pa-render: render a local HTML page to a PNG with the sandbox's headless Chromium (managed by Personal Agent)."""
import argparse, base64, collections, fcntl, json, os, shutil, subprocess, sys, tempfile, time

BROWSER = "/usr/local/bin/chromium"
# Events kept for whoever asked for them (keep), the newest at most: a page cannot fill the memory.
EVENTS_MAX = 1000


class Page:
    """Chrome DevTools over --remote-debugging-pipe: fd 3 carries commands in, fd 4 carries replies out."""

    def __init__(self, width, scale):
        self.profile = tempfile.mkdtemp(prefix="pa-render-")
        to_chrome_r, self.to_chrome = os.pipe()
        self.from_chrome, from_chrome_w = os.pipe()
        # Move the child's ends above 4 so placing them at fds 3 and 4 cannot overwrite one another.
        high = [fcntl.fcntl(fd, fcntl.F_DUPFD, 10) for fd in (to_chrome_r, from_chrome_w)]
        os.close(to_chrome_r)
        os.close(from_chrome_w)
        to_chrome_r, from_chrome_w = high
        # The child sees our pipe ends as fds 3 and 4 (pass_fds keeps those two open after this runs).
        def wire():
            os.dup2(to_chrome_r, 3)
            os.dup2(from_chrome_w, 4)
        # The sandbox container is the isolation boundary; Chromium's own sandbox cannot start inside it.
        args = [BROWSER, "--headless=new", "--no-sandbox", "--remote-debugging-pipe", f"--user-data-dir={self.profile}",
                "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars", "--mute-audio",
                "--disable-extensions", "--allow-file-access-from-files", "about:blank"]
        self.proc = subprocess.Popen(args, pass_fds=(3, 4), preexec_fn=wire,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.close(to_chrome_r)
        os.close(from_chrome_w)
        self.buf = b""
        self.next_id = 0
        self.width, self.scale = width, scale
        # Events (messages without an id) are dropped unless keep, set by the caller, wants them.
        self.events = collections.deque(maxlen=EVENTS_MAX)
        self.keep = None
        try:
            targets = self.call("Target.getTargets")["targetInfos"]
            target = next(t["targetId"] for t in targets if t["type"] == "page")
            self.session = self.call("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
            self.call("Page.enable", session=True)
            self.metrics(1000)
        except BaseException:
            self.close()
            raise

    def call(self, method, params=None, session=False, timeout=60):
        self.next_id += 1
        msg = {"id": self.next_id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = self.session
        os.write(self.to_chrome, json.dumps(msg).encode() + b"\0")
        deadline = time.time() + timeout
        while time.time() < deadline:
            while b"\0" in self.buf:
                raw, self.buf = self.buf.split(b"\0", 1)
                reply = json.loads(raw)
                if "id" not in reply and "method" in reply and self.keep is not None and self.keep(reply):
                    self.events.append(reply)
                elif reply.get("id") == self.next_id:
                    if "error" in reply:
                        raise RuntimeError(f"{method}: {reply['error'].get('message')}")
                    return reply.get("result", {})
            chunk = os.read(self.from_chrome, 1 << 20)
            if not chunk:
                raise RuntimeError("the browser exited")
            self.buf += chunk
        raise RuntimeError(f"{method}: timed out")

    def drain(self):
        """The events kept since the last drain, oldest first."""
        events = list(self.events)
        self.events.clear()
        return events

    def metrics(self, height):
        self.call("Emulation.setDeviceMetricsOverride",
                  {"width": self.width, "height": height, "deviceScaleFactor": self.scale, "mobile": False}, session=True)

    def evaluate(self, expression):
        r = self.call("Runtime.evaluate", {"expression": expression, "awaitPromise": True, "returnByValue": True}, session=True)
        if "exceptionDetails" in r:
            raise RuntimeError(r["exceptionDetails"].get("text", "script error"))
        return r["result"].get("value")

    def close(self):
        try:
            self.proc.terminate()
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()
        shutil.rmtree(self.profile, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(prog="pa-render", description="Render a local HTML file to a PNG (full page height by default).")
    parser.add_argument("html", help="absolute path of the .html file in the workspace")
    parser.add_argument("png", help="absolute path of the .png to write")
    parser.add_argument("--width", type=int, default=1080, help="page width in CSS pixels (default 1080)")
    parser.add_argument("--height", type=int, help="fixed height in CSS pixels; default is the full page height")
    parser.add_argument("--scale", type=float, default=2, help="device pixel ratio (default 2, i.e. a 2160 px wide PNG)")
    a = parser.parse_args()
    html = os.path.abspath(a.html)
    if not os.path.isfile(html):
        sys.exit(json.dumps({"error": f"not found: {html}"}, ensure_ascii=False))
    try:
        page = Page(a.width, a.scale)
    except Exception as err:
        sys.exit(json.dumps({"error": f"could not start the browser: {err}"}, ensure_ascii=False))
    try:
        page.call("Page.navigate", {"url": "file://" + html}, session=True)
        # Wait for the document, its web fonts and its images.
        page.evaluate("""new Promise(r => {const go = () => document.fonts.ready.then(() => Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(d => {i.onload = i.onerror = d;})))).then(() => setTimeout(r, 200)); document.readyState === 'complete' ? go() : addEventListener('load', go);})""")
        height = a.height or int(page.evaluate("Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))"))
        page.metrics(height)
        page.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        shot = page.call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": False,
                                                    "clip": {"x": 0, "y": 0, "width": a.width, "height": height, "scale": 1}}, session=True)
        os.makedirs(os.path.dirname(os.path.abspath(a.png)), exist_ok=True)
        with open(a.png, "wb") as f:
            f.write(base64.b64decode(shot["data"]))
        print(json.dumps({"png": os.path.abspath(a.png), "width": round(a.width * a.scale), "height": round(height * a.scale)}))
    except Exception as err:
        sys.exit(json.dumps({"error": str(err)}, ensure_ascii=False))
    finally:
        page.close()


if __name__ == "__main__":
    main()
