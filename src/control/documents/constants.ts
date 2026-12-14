/** Formats the sandbox is allowed to convert *to*. */
const CONVERT_TARGETS = new Set(["pdf", "docx", "xlsx", "pptx", "csv", "txt", "odt", "ods", "odp", "html"]);

/** Absolute bounds shared with the container-side scripts. */
const MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const MAX_RENDER_PAGES = 50;
/** A single raster page above this is refused before it enters the cache. */
/** An image served inline is bounded too, so a huge "image" cannot be streamed. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/**
 * A picture above MAX_IMAGE_BYTES (a full-size photo saved as PNG is 20+ MB) is shown from a smaller copy the
 * sandbox makes with Pillow: upright, at most PREVIEW_SIDE pixels long, JPEG. The download still gives the original.
 */
const PREVIEW_SIDE = 2560;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const PREVIEW_SCRIPT = `import base64, io, sys
from PIL import Image, ImageOps
try:
    img = Image.open(sys.argv[1])
    img.draft("RGB", (${PREVIEW_SIDE}, ${PREVIEW_SIDE}))
    img = ImageOps.exif_transpose(img).convert("RGB")
    img.thumbnail((${PREVIEW_SIDE}, ${PREVIEW_SIDE}))
    out = io.BytesIO()
    img.save(out, "JPEG", quality=85)
except Exception as e:
    sys.stderr.write(type(e).__name__)
    sys.exit(2)
sys.stdout.write(base64.b64encode(out.getvalue()).decode())
`;
/** A web picture in a message (a product photo, say): fetched by the sandbox, bounded, cached. */
const MAX_WEB_IMAGE_BYTES = 6 * 1024 * 1024;
const WEB_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
const WEB_IMAGE_TTL_MS = 24 * 3600_000;
const WEB_IMAGE_FAILED_TTL_MS = 5 * 60_000;
/** Runs in the sandbox with the URL as its only argument; prints the bytes as base64. */
const WEB_IMAGE_SCRIPT = `import base64, sys, urllib.request
limit = ${MAX_WEB_IMAGE_BYTES}
req = urllib.request.Request(sys.argv[1], headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36", "Accept": "image/webp,image/png,image/jpeg,image/*;q=0.8"})
try:
    with urllib.request.urlopen(req, timeout=15) as r:
        data = r.read(limit + 1)
except Exception as e:
    sys.stderr.write(type(e).__name__)
    sys.exit(2)
if len(data) > limit:
    sys.exit(3)
sys.stdout.write(base64.b64encode(data).decode())
`;

/** A widget's web request (widgets.ts), made from the sandbox: the request arrives as JSON on stdin. */
export const WEB_FETCH_LIMITS = { bytes: 2 * 1024 * 1024, body: 256 * 1024, timeoutMs: 20_000 };
export const WEB_FETCH_SCRIPT = `import base64, ipaddress, json, socket, sys, urllib.error, urllib.parse, urllib.request
limit = ${WEB_FETCH_LIMITS.bytes}
spec = json.load(sys.stdin)
def public(url):
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password:
        return False
    try:
        infos = socket.getaddrinfo(u.hostname, u.port or (443 if u.scheme == "https" else 80))
    except Exception:
        return False
    return all(ipaddress.ip_address(i[4][0].split("%")[0]).is_global for i in infos)
class Redirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not public(newurl):
            raise urllib.error.URLError("blocked")
        return super().redirect_request(req, fp, code, msg, headers, newurl)
def out(o, code=0):
    sys.stdout.write(json.dumps(o)); sys.exit(code)
if not public(spec["url"]):
    out({"error": "BLOCKED"}, 4)
body = spec.get("body")
req = urllib.request.Request(spec["url"], data=None if body is None else body.encode(), method=spec.get("method", "GET"), headers=spec.get("headers", {}))
req.add_header("User-Agent", spec.get("headers", {}).get("User-Agent") or "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36")
try:
    r = urllib.request.build_opener(Redirect).open(req, timeout=${WEB_FETCH_LIMITS.timeoutMs / 1000 - 2})
except urllib.error.HTTPError as e:
    r = e
except Exception as e:
    out({"error": "BLOCKED" if "blocked" in str(e) else "FETCH_FAILED", "detail": type(e).__name__}, 2)
data = r.read(limit + 1)
ctype = r.headers.get("content-type", "") if r.headers else ""
res = {"status": r.status if hasattr(r, "status") else r.code, "url": r.geturl(), "contentType": ctype, "truncated": len(data) > limit}
data = data[:limit]
textual = ctype.split(";")[0].strip().lower()
if textual.startswith("text/") or textual.endswith("json") or textual.endswith("xml") or textual in ("application/javascript", "application/x-www-form-urlencoded", ""):
    res["text"] = data.decode(r.headers.get_content_charset() or "utf-8", "replace") if r.headers else data.decode("utf-8", "replace")
else:
    res["base64"] = base64.b64encode(data).decode()
out(res)
`;

export {
  CONVERT_TARGETS,
  MAX_SOURCE_BYTES,
  MAX_RENDER_PAGES,
  MAX_IMAGE_BYTES,
  PNG_MAGIC,
  PREVIEW_SCRIPT,
  MAX_WEB_IMAGE_BYTES,
  WEB_IMAGE_CACHE_BYTES,
  WEB_IMAGE_TTL_MS,
  WEB_IMAGE_FAILED_TTL_MS,
  WEB_IMAGE_SCRIPT,
};
