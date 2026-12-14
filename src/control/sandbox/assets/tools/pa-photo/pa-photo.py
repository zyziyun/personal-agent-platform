#!/usr/bin/env python3
"""pa-photo: retouch real photos and keep the people exactly as photographed, managed by Personal Agent.

retouch develops the photo's light and color (LightCraft's develop controls, the same as Lightroom's panel, or a
plain even adjustment), softens skin gently when asked (skin only, never eyes, brows, lips or hair) and, when asked,
cleans up or replaces only the background around the people (who are cut out and put back pixel for pixel). It can
also change one region on its own (people, background, faces, a sky gradient, a radial spot), heal small spots, take the
white balance from a neutral point, and crop to an aspect ratio or an official ID photo size. check compares the faces
of an edited photo with the original. The cut-out model (rembg) lives in a private venv and
LightCraft in its own folder; setup installs both after the sandbox starts, or the first command that needs them.
"""
import argparse, fcntl, json, math, os, shutil, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
VENV = os.path.join(HERE, "venv")
VENV_PY = os.path.join(VENV, "bin", "python")
MODELS = os.path.join(HERE, "models")
REQUIREMENTS = ["rembg==2.0.69", "onnxruntime==1.23.2", "opencv-python-headless==4.14.0.94"]
# People (with their clothes and what they hold) by default; anything else (a product, a pet) on request.
MODELS_BY_SUBJECT = {"people": "u2net_human_seg", "any": "isnet-general-use"}
# OpenCV's YuNet face detector, pinned to one commit and checked by hash.
FACE_MODEL = "face_detection_yunet_2023mar.onnx"
FACE_MODEL_URL = "https://github.com/opencv/opencv_zoo/raw/f12e12798e8314f7c074a6656816c048dcc95b7a/models/face_detection_yunet/" + FACE_MODEL
FACE_MODEL_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
# A face whose fine detail matches the original less than this was redrawn, not retouched.
SIMILAR = 0.85
STUDIO = "#EEE5D8"
# LightCraft (github.com/storytold/lightcraft), an open-source photo developer: one pinned release, checked by hash.
LIGHTCRAFT_VERSION = "0.14.0"
LIGHTCRAFT_SHA256 = {"x86_64": "b8233b9373d6e99b1180c1c39fdcb13d49c441f80092770831fab195c4c4fda2",
                     "aarch64": "eba0b3ca3704b7023fc485897443ecaaf40b378540a9921f59c9ca74f2f8cfe0"}
LIGHTCRAFT_DIR = os.path.join(HERE, "lightcraft-" + LIGHTCRAFT_VERSION)
LIGHTCRAFT = os.path.join(LIGHTCRAFT_DIR, "bin", "lightcraft-cli")
# Starting points for common asks, all LightCraft controls; --develop changes any control on top. "set" gives controls
# their values, "adjust" moves them from where auto left them (white balance), "then" runs LightCraft commands first,
# "manual" starts from the photo as shot (a night stays a night).
LOOKS = {
    "bright": {"set": {"light.exposure": 0.2, "light.shadows": 30, "light.highlights": -25, "color.vibrance": 10}},
    "clear": {"set": {"effects.dehaze": 12, "effects.clarity": 8, "light.blacks": -8, "color.vibrance": 12}},
    "sky": {"set": {"light.highlights": -70, "light.whites": -15, "mixer.blue.sat": 15, "mixer.blue.lum": -15, "effects.dehaze": 8}},
    # A warm, soft portrait: warmer light, skin kept from turning orange, a hint of gold in the highlights.
    "warm": {"set": {"color.vibrance": 8, "mixer.orange.sat": -6, "mixer.orange.lum": 6, "grading.highlights.hue": 40,
                     "grading.highlights.sat": 10, "effects.clarity": -5},
             "adjust": {"wb.temp": 350}},
    # Soft film: a matte curve (blacks lifted, whites eased), cool shadows and warm highlights, less saturation, fine grain.
    "film": {"set": {"color.saturation": -10, "grading.shadows.hue": 200, "grading.shadows.sat": 12,
                     "grading.highlights.hue": 42, "grading.highlights.sat": 10, "grain.amount": 12, "grain.size": 20},
             "then": [["develop.curve", {"channel": "master", "points": [[0, 0.05], [0.25, 0.25], [0.75, 0.77], [1, 0.96]]}]]},
    # Clean commercial: bright clean whites, true colors, crisp detail (products, food, catalog portraits).
    "clean": {"set": {"light.whites": 12, "light.blacks": -6, "color.vibrance": 6, "effects.clarity": 6,
                      "effects.dehaze": 3, "detail.sharpenAmount": 35, "detail.sharpenMasking": 40}},
    # Black and white from the photo's own colors, with a little more contrast and depth.
    "mono": {"set": {"light.contrast": 12, "effects.clarity": 6},
             "then": [["develop.treatment", {"bw": True}], ["develop.autoBwMix", {}]]},
    # A night or low-light scene: kept dark, lights held back, noise cleaned up.
    "night": {"manual": True, "set": {"light.highlights": -45, "light.shadows": 20, "light.blacks": -8, "color.vibrance": 6,
                                      "detail.nrLuminance": 25, "detail.nrColor": 40, "detail.sharpenAmount": 20, "detail.sharpenMasking": 50}},
}
# Regions --local can adjust on their own (see local_masks).
LOCAL_REGIONS = ("people", "background", "faces", "top", "bottom", "radial")
# Heal spots stay small: a blemish, a crumb, a speck of dust, never a feature.
MAX_HEAL_RADIUS = 0.02
MAX_HEAL_SPOTS = 40
# LightCraft keeps its own settings and models (the face detector the blemish finder needs) next to this tool.
LIGHTCRAFT_CONFIG = os.path.join(HERE, "lightcraft-config")
# Official ID photo rules (sources in the skill's references/id-photos.md): the print size in millimetres, the pixels
# delivered, the head height (chin to the top of the hair) allowed as a share of the photo's height, and the margin above
# the head. 1inch/2inch are common Chinese print sizes with no official head rule. Canada is left out on purpose: its
# rules forbid any edit, cropping included.
ID_PHOTOS = {
    "us": {"mm": (51, 51), "px": (1200, 1200), "head": (0.50, 0.69), "top": 0.11},
    "schengen": {"mm": (35, 45), "px": (827, 1063), "head": (0.711, 0.80), "top": 0.07},
    "uk": {"mm": (35, 45), "px": (827, 1063), "head": (0.644, 0.756), "top": 0.09},
    "cn": {"mm": (33, 48), "px": (390, 567), "head": (0.583, 0.688), "top": 0.083},
    "cn-visa": {"mm": (33, 48), "px": (354, 472), "head": (0.583, 0.688), "top": 0.083},
    "1inch": {"mm": (25, 35), "px": (295, 413), "head": (0.60, 0.70), "top": 0.10},
    "2inch": {"mm": (35, 49), "px": (413, 579), "head": (0.60, 0.70), "top": 0.10},
}
ASPECTS = {"1:1": (1, 1), "4:5": (4, 5), "5:4": (5, 4), "3:4": (3, 4), "4:3": (4, 3), "2:3": (2, 3), "3:2": (3, 2),
           "9:16": (9, 16), "16:9": (16, 9)}


def out(data):
    print(json.dumps(data, ensure_ascii=False, indent=2))


def fail(message, code=1):
    out({"ok": False, "error": message})
    sys.exit(code)


# ---------- the private venv ----------

def stamp_text():
    return json.dumps({"requirements": REQUIREMENTS, "model": MODELS_BY_SUBJECT["people"], "python": sys.version.split()[0]})


def venv_ready():
    try:
        with open(os.path.join(VENV, "pa-photo.stamp")) as f:
            return os.path.exists(VENV_PY) and f.read() == stamp_text()
    except OSError:
        return False


def face_model():
    """The face detector's file, fetched once and checked against its pinned hash."""
    import hashlib, urllib.request
    path = os.path.join(MODELS, FACE_MODEL)
    def good():
        try:
            with open(path, "rb") as f:
                return hashlib.sha256(f.read()).hexdigest() == FACE_MODEL_SHA256
        except OSError:
            return False
    if good():
        return path
    os.makedirs(MODELS, exist_ok=True)
    tmp = path + ".part"
    with urllib.request.urlopen(FACE_MODEL_URL, timeout=60) as res, open(tmp, "wb") as f:
        f.write(res.read())
    os.replace(tmp, path)
    if not good():
        os.remove(path)
        fail("The face detector download did not match its pinned hash.")
    return path


def ensure_venv():
    """Create the venv with the pinned libraries and fetch the cut-out model once; parallel callers wait on one lock."""
    if venv_ready():
        return False
    os.makedirs(MODELS, exist_ok=True)
    with open(os.path.join(HERE, ".venv.lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if venv_ready():
            return False
        print("pa-photo: installing the photo tools (a new sandbox, a minute or two).", file=sys.stderr)
        shutil.rmtree(VENV, ignore_errors=True)
        steps = [[sys.executable, "-m", "venv", VENV],
                 [VENV_PY, "-m", "pip", "install", "--quiet", "--disable-pip-version-check", *REQUIREMENTS],
                 [VENV_PY, "-c", "import rembg; rembg.new_session(%r)" % MODELS_BY_SUBJECT["people"]]]
        env = dict(os.environ, U2NET_HOME=MODELS)
        for step in steps:
            res = subprocess.run(step, capture_output=True, text=True, timeout=1800, env=env)
            if res.returncode != 0:
                shutil.rmtree(VENV, ignore_errors=True)
                fail("Installing the photo tools failed: " + (res.stderr or res.stdout).strip()[-500:])
        face_model()
        with open(os.path.join(VENV, "pa-photo.stamp"), "w") as f:
            f.write(stamp_text())
        return True


def lightcraft_ready():
    return os.access(LIGHTCRAFT, os.X_OK)


def ensure_lightcraft():
    """Install the pinned LightCraft release once (about 110 MB); parallel callers wait on one lock. Raises on failure."""
    if lightcraft_ready():
        return False
    import hashlib, platform, tarfile, tempfile, urllib.request
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(platform.machine().lower(), platform.machine().lower())
    if arch not in LIGHTCRAFT_SHA256:
        raise RuntimeError("LightCraft has no Linux build for this processor (%s)." % arch)
    with open(os.path.join(HERE, ".lightcraft.lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if lightcraft_ready():
            return False
        print("pa-photo: installing LightCraft %s (about 110 MB, once)." % LIGHTCRAFT_VERSION, file=sys.stderr)
        name = "lightcraft-%s-linux-%s" % (LIGHTCRAFT_VERSION, arch)
        url = "https://github.com/storytold/lightcraft/releases/download/v%s/%s.tar.gz" % (LIGHTCRAFT_VERSION, name)
        tmp = tempfile.mkdtemp(dir=HERE, prefix=".lightcraft-")
        try:
            archive, digest = os.path.join(tmp, "a.tgz"), hashlib.sha256()
            with urllib.request.urlopen(url, timeout=120) as res, open(archive, "wb") as f:
                while True:
                    chunk = res.read(1 << 20)
                    if not chunk:
                        break
                    digest.update(chunk)
                    f.write(chunk)
            if digest.hexdigest() != LIGHTCRAFT_SHA256[arch]:
                raise RuntimeError("The LightCraft download did not match its pinned hash.")
            with tarfile.open(archive) as t:
                if hasattr(tarfile, "data_filter"):
                    t.extractall(tmp, filter="data")
                else:
                    t.extractall(tmp)
            found = [d for d in os.listdir(tmp) if os.path.isfile(os.path.join(tmp, d, "bin", "lightcraft-cli"))]
            if not found:
                raise RuntimeError("The LightCraft archive has no lightcraft-cli.")
            os.replace(os.path.join(tmp, found[0]), LIGHTCRAFT_DIR)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        # Older releases go once this one is in place.
        for old in os.listdir(HERE):
            if old.startswith("lightcraft-") and os.path.join(HERE, old) != LIGHTCRAFT_DIR:
                shutil.rmtree(os.path.join(HERE, old), ignore_errors=True)
        return True


def in_venv():
    """Run this command inside the venv (re-executing once if needed)."""
    if os.path.realpath(sys.prefix) == os.path.realpath(VENV):
        return
    ensure_venv()
    os.environ["U2NET_HOME"] = MODELS
    os.execv(VENV_PY, [VENV_PY, os.path.abspath(__file__), *sys.argv[1:]])


# ---------- images ----------

def load(path):
    from PIL import Image, ImageOps
    if not os.path.isfile(path):
        fail("No such image: " + path)
    try:
        img = ImageOps.exif_transpose(Image.open(path))
    except Exception as err:
        fail("Not an image this tool can read (%s): %s" % (path, err))
    return img if img.mode == "RGB" else img.convert("RGB")


def to_float(img):
    import numpy as np
    return np.asarray(img, dtype=np.float32) / 255.0


def save(arr, path, source_info=None):
    """Save 8-bit RGB pixels as JPEG (quality 95, full color detail) or PNG, keeping the original's color profile."""
    from PIL import Image
    os.makedirs(os.path.dirname(os.path.abspath(path)) or ".", exist_ok=True)
    img = Image.fromarray(arr)
    icc = (source_info or {}).get("icc_profile")
    extra = {"dpi": tuple(source_info["dpi"])} if (source_info or {}).get("dpi") else {}
    if path.lower().endswith((".jpg", ".jpeg")):
        img.save(path, quality=95, subsampling=0, icc_profile=icc, **extra)
    else:
        img.save(path, icc_profile=icc, **extra)


# Photos are worked on in 8 bits with lookup tables and in strips of rows: a 24-megapixel photo stays well within
# the sandbox's memory, where whole-photo float arrays would need several gigabytes.
MASK_SIDE = 2048
STRIP = 512


def subject_mask(path, size, subject="people"):
    """The people and what they hold in the photo at path, as a soft alpha in 0..1 at its size (w, h).

    The cut-out model runs in its own short-lived process on a copy at most MASK_SIDE pixels long, before the
    photo itself is worked on: the model's memory (about a gigabyte) is gone by then instead of adding up."""
    import cv2
    import numpy as np
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        mask = os.path.join(tmp, "mask.png")
        res = subprocess.run([sys.executable, os.path.abspath(__file__), "_mask", path, mask, subject], capture_output=True, text=True, timeout=600)
        if res.returncode != 0 or not os.path.exists(mask):
            fail("Could not find the people in the photo: " + (res.stderr or res.stdout).strip()[-300:])
        alpha = cv2.imread(mask, cv2.IMREAD_GRAYSCALE).astype(np.float32) / 255.0
    return cv2.resize(alpha, size, interpolation=cv2.INTER_LINEAR) if alpha.shape[::-1] != tuple(size) else alpha


def cmd_mask(args):
    import rembg
    img = load(args.input)
    w, h = img.size
    scale = min(1.0, MASK_SIDE / max(w, h))
    if scale < 1:
        img = img.resize((max(1, round(w * scale)), max(1, round(h * scale))))
    rembg.remove(img, session=rembg.new_session(MODELS_BY_SUBJECT[args.subject]), only_mask=True, post_process_mask=True).convert("L").save(args.output)


def feather(alpha, size):
    """Soften the cut-out edge by about a thousandth of the photo, so it never reads as pasted."""
    import cv2
    return cv2.GaussianBlur(alpha, (0, 0), max(0.8, max(size) / 1500.0))


# ---------- light and color, the same for every pixel ----------

def tone_tables(pixels, light, exposure, warmth, contrast, weight=None):
    """One 256-entry table per channel for the whole adjustment: auto light, exposure, warmth and contrast."""
    import numpy as np
    x = np.linspace(0, 1, 256, dtype=np.float64)
    curve = x.copy()
    if light == "auto":
        lum = pixels[..., 0] * 0.2126 + pixels[..., 1] * 0.7152 + pixels[..., 2] * 0.0722
        mean = float((lum * weight).sum() / max(weight.sum(), 1e-6)) if weight is not None else float(lum.mean())
        # A gentle pull of the people's mid-tones toward a bright, natural portrait level, never a full correction.
        gamma = math.log(0.52) / math.log(min(max(mean, 0.05), 0.95))
        gamma = 1.0 + (min(max(gamma, 0.75), 1.25) - 1.0) * 0.7
        curve = np.power(curve, 1.0 / gamma)
    curve = curve * (2.0 ** exposure)
    tables = []
    for gain in ((1.0 + 0.05 * warmth), (1.0 + 0.01 * warmth), (1.0 - 0.06 * warmth)):
        c = np.clip(curve * gain, 0, 1)
        if contrast:
            # An S-curve around mid-grey; black and white stay where they are.
            c = np.clip(c + 1.5 * contrast * c * (1 - c) * (2 * c - 1), 0, 1)
        tables.append(np.round(c * 255).astype(np.uint8))
    return tables


def adjust(rgb, tables, saturation):
    """The adjusted photo, 8-bit: the same tables for every pixel, so faces keep every detail they had."""
    import cv2
    import numpy as np
    out_ = np.empty_like(rgb)
    for ch in range(3):
        out_[..., ch] = cv2.LUT(rgb[..., ch], tables[ch])
    if saturation:
        for y0 in range(0, out_.shape[0], STRIP):
            block = out_[y0:y0 + STRIP]
            hsv = cv2.cvtColor(block, cv2.COLOR_RGB2HSV).astype(np.float32)
            hsv[..., 1] = np.clip(hsv[..., 1] * (1.0 + saturation), 0, 255)
            block[...] = cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2RGB)
    return out_


# ---------- backgrounds ----------

def hex_color(value):
    v = value.lstrip("#")
    try:
        if len(v) != 6:
            raise ValueError
        return [int(v[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    except ValueError:
        fail("A color is #RRGGBB, e.g. %s" % STUDIO)


def smooth_background(rgb, alpha):
    """The photo's own background with every wrinkle and fold ironed out: its color, light falloff and soft shadows stay."""
    import cv2
    import numpy as np
    h, w = alpha.shape
    scale = 768.0 / max(h, w)
    size = (max(1, int(w * scale)), max(1, int(h * scale)))
    small = cv2.resize(rgb, size, interpolation=cv2.INTER_AREA)
    hole = cv2.dilate((cv2.resize(alpha, size, interpolation=cv2.INTER_AREA) > 0.05).astype(np.uint8), np.ones((9, 9), np.uint8))
    filled = cv2.inpaint(small, hole, 9, cv2.INPAINT_TELEA)
    flat = cv2.GaussianBlur(filled.astype(np.float32), (0, 0), max(size) / 40.0)
    return lambda y0, y1: rows_of(flat, w, h, y0, y1) / 255.0


def rows_of(small, w, h, y0, y1):
    """Rows y0..y1 of a small picture scaled up to w x h, without making the whole big one."""
    import cv2
    import numpy as np
    sh = small.shape[0]
    ys = (np.arange(y0, y1, dtype=np.float32) + 0.5) * sh / h - 0.5
    xs = (np.arange(w, dtype=np.float32) + 0.5) * small.shape[1] / w - 0.5
    mx, my = np.meshgrid(xs, ys)
    return cv2.remap(small, mx, my, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def studio_background(shape, color, alpha):
    """A seamless studio sweep in one color: lighter in the middle, a slightly darker floor, a soft vignette, a fine grain."""
    import numpy as np
    h, w = shape
    base = np.array(color, dtype=np.float32)
    rows = np.where(alpha.max(axis=1) > 0.5)[0]
    floor = (rows[-1] / h) if rows.size else 0.85
    x = np.linspace(-1, 1, w, dtype=np.float32)[None, :]

    def block(y0, y1):
        y = (np.arange(y0, y1, dtype=np.float32) / max(h - 1, 1))[:, None]
        wall = 0.95 + 0.07 * np.exp(-((y - 0.45) ** 2) / 0.08)
        sweep = np.where(y > floor - 0.08, 1.0 - 0.05 * np.clip((y - floor + 0.08) / 0.3, 0, 1), 1.0)
        shade = (wall * sweep * (1.0 - 0.08 * x ** 2 - 0.06 * ((y - 0.5) * 2) ** 2))[..., None]
        grain = np.random.default_rng(y0).normal(0, 0.6 / 255.0, (y1 - y0, w, 1)).astype(np.float32)
        return np.clip(base[None, None, :] * shade + grain, 0, 1)
    return block


def plate_background(path, size):
    """A background picture (an empty studio, a scene) cropped to fill the photo."""
    import numpy as np
    from PIL import ImageOps
    plate = np.asarray(ImageOps.fit(load(path), size))
    return lambda y0, y1: plate[y0:y1].astype(np.float32) / 255.0


def contact_shadow(alpha):
    """A soft shadow where the people meet the floor, so they stand on the new background instead of floating."""
    import cv2
    import numpy as np
    h, w = alpha.shape
    rows = np.where(alpha.max(axis=1) > 0.5)[0]
    if not rows.size:
        return lambda y0, y1: np.zeros((y1 - y0, w), np.float32)
    scale = 512.0 / max(h, w)
    small = cv2.resize(alpha, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
    blurred = cv2.GaussianBlur(small, (0, 0), max(small.shape) / 60.0)
    bottom = rows[-1]

    def block(y0, y1):
        y = np.arange(y0, y1, dtype=np.float32)[:, None]
        near_floor = np.clip(1.0 - np.abs(y - bottom) / (h * 0.12), 0, 1)
        return np.clip(rows_of(blurred, w, h, y0, y1) * near_floor * 0.35, 0, 0.35)
    return block


# ---------- checking the cut-out ----------

def cutout_warnings(img, alpha):
    """Signs that the cut-out lost part of a person: a face kept without the body under it, or a face left out."""
    import numpy as np
    h, w = alpha.shape
    warnings = []
    for (x, y, fw, fh) in faces_in(img):
        face = alpha[y:y + fh, x:x + fw]
        if face.size and float(face.mean()) < 0.5:
            warnings.append("A face at %d,%d is not in the cut-out (it would be replaced by the background)." % (x, y))
            continue
        top, bottom = y + fh, min(h, y + fh + int(fh * 1.5))
        if bottom - top < fh * 0.5:
            continue  # the face is at the bottom edge: no body in the photo to look for
        body = alpha[top:bottom, max(0, x - fw // 2):min(w, x + fw + fw // 2)]
        if body.size and float(body.mean()) < 0.35:
            warnings.append("The person whose face is at %d,%d seems cut off below the head (their body was taken for background)." % (x, y))
    return warnings


def save_cutout_preview(img, soft, path):
    """The kept people on plain grey, at most 1200 pixels long, to see what the cut-out kept and lost."""
    import cv2
    import numpy as np
    from PIL import Image
    scale = min(1.0, 1200.0 / max(img.size))
    size = (max(1, int(img.size[0] * scale)), max(1, int(img.size[1] * scale)))
    rgb = np.asarray(img.resize(size)).astype(np.float32)
    a = cv2.resize(soft, size, interpolation=cv2.INTER_AREA)[..., None]
    Image.fromarray(np.clip(rgb * a + 128.0 * (1 - a), 0, 255).astype(np.uint8)).save(path, quality=88)


# ---------- developing with LightCraft ----------

# What LightCraft found while developing (the blemishes it healed), for the report.
FOUND = {}


def ensure_face_detector():
    """The blemish finder needs LightCraft's face detector: the same pinned YuNet file check uses, installed once into
    LightCraft's own settings next to this tool (an MIT-licensed model already in use here)."""
    if os.path.exists(os.path.join(LIGHTCRAFT_CONFIG, "lightcraft", "models", "yunet-2023mar", "model.onnx")):
        return
    try:
        ensure_lightcraft()
    except Exception as err:
        fail("LightCraft is not available: %s" % err)
    res = subprocess.run([LIGHTCRAFT, "run", "faces.models.install",
                          json.dumps({"path": face_model(), "acknowledged": True, "activate": False})],
                         capture_output=True, text=True, timeout=120, env=lightcraft_env())
    if res.returncode != 0:
        fail("Could not set up the blemish finder: " + (res.stdout or res.stderr).strip()[-300:])


def lightcraft_env():
    """LightCraft's settings and models live next to this tool, not in the user's home."""
    return dict(os.environ, XDG_CONFIG_HOME=LIGHTCRAFT_CONFIG)


def develop(src, dest, auto, settings, nudges=None, pre=None, post=None):
    """Develop src into dest (an 8-bit PNG at full size) with LightCraft: its auto settings when asked, then pre
    commands (a white balance pick, a look's black and white or curve), settings (control id -> value) on top, nudges
    (control id -> change from there), then post commands (heal spots). Returns what auto chose (or None)."""
    try:
        ensure_lightcraft()
    except Exception as err:
        fail("LightCraft is not available: %s Tell the user; only if they still want the photo now, retouch with --engine basic (a plain even adjustment)." % err)
    cmd = [LIGHTCRAFT, "run", "--import", src]
    if auto:
        cmd.append("develop.auto")
    for name, params in pre or []:
        cmd += [name, json.dumps(params)]
    for key, value in settings.items():
        cmd += ["develop.set", "control=" + key, "value=" + repr(float(value))]
    for key, delta in (nudges or {}).items():
        cmd += ["develop.adjust", "control=" + key, "delta=" + repr(float(delta))]
    for name, params in post or []:
        cmd += [name, json.dumps(params)]
    cmd += ["app.export", "path=" + dest, "format=png", "longEdge=0", "metadata=none"]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=600, env=lightcraft_env())
    chosen = None
    for line in res.stdout.splitlines():
        try:
            step = json.loads(line)
        except ValueError:
            continue
        if not step.get("ok"):
            fail("LightCraft could not %s: %s" % (step.get("command"), step.get("error")))
        if step.get("command") == "develop.auto":
            chosen = step.get("result")
        if step.get("command") == "spot.findBlemishes":
            FOUND["blemishes"] = (step.get("result") or {}).get("spots", [])
    if res.returncode != 0 or not os.path.exists(dest):
        fail("LightCraft did not develop the photo: " + (res.stderr or res.stdout).strip()[-400:])
    return chosen


def develop_values(pairs):
    """--develop control=value pairs, checked: LightCraft's control ids (light.exposure, effects.dehaze, …) and numbers."""
    import re
    values = {}
    for pair in pairs or []:
        key, _, value = pair.partition("=")
        key = key.strip()
        if not re.match(r"^[a-z]+(\.[a-zA-Z]+)+$", key):
            fail("--develop takes control=value with a LightCraft control id, e.g. light.shadows=40 (got %r)." % pair)
        try:
            values[key] = float(value)
        except ValueError:
            fail("--develop %s needs a number." % key)
    return values


def skin_mask(rgb, people):
    """Where the people's skin is (face, neck, arms), soft-edged: skin tones inside the people, never eyes, brows,
    lips, hair, clothes or the background."""
    import cv2
    import numpy as np
    h, w = people.shape
    scale = min(1.0, 2048.0 / max(h, w))
    size = (max(1, int(w * scale)), max(1, int(h * scale)))
    ycc = cv2.cvtColor(cv2.resize(rgb, size, interpolation=cv2.INTER_AREA), cv2.COLOR_RGB2YCrCb)
    y, cr, cb = ycc[..., 0], ycc[..., 1], ycc[..., 2]
    m = ((cr >= 135) & (cr <= 180) & (cb >= 80) & (cb <= 135) & (y >= 40)).astype(np.float32)
    k = max(3, int(max(size) / 400)) | 1
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((k, k), np.uint8))
    m = cv2.GaussianBlur(m, (0, 0), max(size) / 600.0) * cv2.resize((people > 0.5).astype(np.float32), size, interpolation=cv2.INTER_AREA)
    return cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR)


# ---------- options with positions ----------

def numbers(text, count, what):
    """count comma-separated numbers, or a clear failure naming the option."""
    try:
        vals = [float(v) for v in str(text).split(",")]
        if len(vals) != count:
            raise ValueError
        return vals
    except ValueError:
        fail("%s takes %d comma-separated numbers (got %r)." % (what, count, text))


def heal_spots(values, size):
    """--heal x,y,r (pixels in the original) as LightCraft heal spots; only small spots, never a feature."""
    w, h = size
    long_edge = float(max(w, h))
    spots = []
    if len(values or []) > MAX_HEAL_SPOTS:
        fail("At most %d --heal spots per photo." % MAX_HEAL_SPOTS)
    for v in values or []:
        x, y, r = numbers(v, 3, "--heal")
        if not (0 <= x < w and 0 <= y < h) or r <= 0:
            fail("--heal %s is outside the photo (%dx%d) or has no radius." % (v, w, h))
        if r > MAX_HEAL_RADIUS * long_edge:
            fail("--heal radius %g px is too big: a heal spot is a small blemish or speck (at most %d px on this photo). Larger areas stay as they are." % (r, int(MAX_HEAL_RADIUS * long_edge)))
        # LightCraft's spot size is its diameter as a fraction of the long edge; a little margin covers the spot's rim.
        spots.append(["spot.add", {"mode": "heal", "points": [[x / w, y / h]], "size": round(2.6 * r / long_edge, 5)}])
    return spots


def local_specs(groups):
    """--local REGION CONTROL=DELTA … as (region, value, {control: delta}), checked before anything runs."""
    specs = []
    for group in groups or []:
        region, deltas = group[0], develop_values(group[1:])
        kind, _, value = region.partition("=")
        if kind not in LOCAL_REGIONS:
            fail("--local region is one of people, background, faces, top=F, bottom=F, radial=X,Y,R (got %r)." % region)
        if not deltas:
            fail("--local %s needs at least one CONTROL=DELTA, e.g. light.exposure=0.3." % region)
        if kind in ("top", "bottom"):
            f = numbers(value, 1, "--local " + kind)[0]
            if not 0 < f <= 1:
                fail("--local %s=F: F is how far down (top) or up (bottom) the change fades out, 0..1." % kind)
            value = f
        elif kind == "radial":
            value = numbers(value, 3, "--local radial=X,Y,R")
        elif value:
            fail("--local %s takes no value." % kind)
        specs.append((kind, value, deltas))
    return specs


MASK_SMALL = 1024


def local_masks(specs, size, people=None, faces=()):
    """One soft weight per --local region, 0..1, on a small copy (at most MASK_SMALL long): wide, smooth falloffs never
    draw an edge. people: the cut-out (full size) where the region needs it; faces: face boxes in the original."""
    import cv2
    import numpy as np
    w, h = size
    scale = min(1.0, float(MASK_SMALL) / max(w, h))
    sw, sh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
    soft_edge = max(sw, sh) / 60.0
    small_people = None
    if people is not None:
        small_people = cv2.GaussianBlur(cv2.resize(people.astype(np.float32), (sw, sh), interpolation=cv2.INTER_AREA), (0, 0), soft_edge)
    ys = (np.arange(sh, dtype=np.float32) + 0.5) / sh
    smooth = lambda t: t * t * (3 - 2 * t)
    masks = []
    for kind, value, _ in specs:
        if kind in ("people", "background"):
            m = small_people if kind == "people" else 1.0 - small_people
        elif kind == "faces":
            m = np.zeros((sh, sw), np.float32)
            for (x, y, fw, fh) in faces:
                # The face and a little around it (forehead, chin), feathered wide: light that follows the face.
                cv2.ellipse(m, (int((x + fw / 2.0) * scale), int((y + fh * 0.45) * scale)),
                            (max(1, int(fw * 0.7 * scale)), max(1, int(fh * 0.85 * scale))), 0, 0, 360, 1.0, -1)
            m = cv2.GaussianBlur(m, (0, 0), max(1.0, (max(f[2] for f in faces) * scale / 6.0) if faces else 1.0))
        elif kind in ("top", "bottom"):
            t = ys if kind == "top" else 1.0 - ys
            ramp = smooth(np.clip(1.0 - t / value, 0, 1))[:, None]
            m = np.repeat(ramp, sw, axis=1)
            if small_people is not None:
                m = m * (1.0 - small_people)
        else:
            cx, cy, r = value
            yy, xx = np.mgrid[0:sh, 0:sw].astype(np.float32)
            d = np.sqrt((xx - cx * scale) ** 2 + (yy - cy * scale) ** 2) / max(r * scale, 1.0)
            m = smooth(np.clip(1.5 - d, 0, 1))  # full inside half the radius, fading out to nothing at 1.5 R
        masks.append(np.clip(m, 0, 1).astype(np.float32))
    return masks


def subject_box(alpha, faces, size):
    """The part of the photo that matters for a crop: the faces (with room around them) or else the people."""
    import numpy as np
    w, h = size
    if faces:
        xs = [f[0] for f in faces] + [f[0] + f[2] for f in faces]
        ys = [f[1] for f in faces] + [f[1] + f[3] for f in faces]
        return min(xs), min(ys), max(xs), max(ys)
    if alpha is not None and alpha.max() > 0.5:
        rows, cols = np.where(alpha > 0.5)
        return int(cols.min()), int(rows.min()), int(cols.max()), int(rows.max())
    return 0, 0, w, h


def aspect_crop(size, ratio, box):
    """The largest crop of ratio (w, h) inside the photo, centred on box as far as the frame allows: (x0, y0, x1, y1)."""
    w, h = size
    rw, rh = ratio
    cw, ch = (w, int(round(w * rh / float(rw)))) if w * rh <= h * rw else (int(round(h * rw / float(rh))), h)
    cx, cy = (box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0
    # Faces sit a little above the middle of a good portrait crop.
    cy = cy + ch * 0.1 if box != (0, 0, w, h) else cy
    x0 = int(round(min(max(cx - cw / 2.0, 0), w - cw)))
    y0 = int(round(min(max(cy - ch / 2.0, 0), h - ch)))
    return x0, y0, x0 + cw, y0 + ch


def head_top(alpha, face):
    """The top of the head (hair included) above a face, from the cut-out; the face box alone when there is none."""
    import numpy as np
    x, y, fw, fh = face
    if alpha is not None:
        cols = alpha[:, max(0, int(x + fw * 0.25)):int(x + fw * 0.75)]
        rows = np.where(cols.max(axis=1) > 0.5)[0]
        rows = rows[rows <= y + fh * 0.5]
        if rows.size:
            return int(rows.min())
    # YuNet's box starts around the brows; the hair is about half a box higher.
    return int(y - fh * 0.5)


def id_crop(size, spec, face, top_of_head):
    """The crop for an official ID photo: the head (chin to the top of the hair) at the middle of the allowed share of the
    height, the top of the head the given margin below the top edge, centred on the face. None when the photo has no room."""
    w, h = size
    pw, ph = spec["px"]
    x, y, fw, fh = face
    chin = y + fh
    head = chin - top_of_head
    share = sum(spec["head"]) / 2.0
    ch = head / share
    cw = ch * pw / float(ph)
    y0 = top_of_head - spec["top"] * ch
    x0 = x + fw / 2.0 - cw / 2.0
    box = tuple(int(round(v)) for v in (x0, y0, x0 + cw, y0 + ch))
    if box[0] < 0 or box[1] < 0 or box[2] > w or box[3] > h:
        return None, share
    return box, share


# ---------- commands ----------

def cmd_setup(args):
    installed = ensure_venv()
    try:
        lightcraft = ensure_lightcraft()
    except Exception as err:
        # The even light and color adjustment, the backgrounds and check still work; retouch tries again when asked.
        return out({"ok": True, "installed": installed, "lightcraft": "failed: %s" % err})
    out({"ok": True, "installed": installed or lightcraft, "lightcraft": LIGHTCRAFT_VERSION})


def cmd_retouch(args):
    import cv2
    import numpy as np
    from PIL import Image, ImageOps
    if os.path.realpath(args.input) == os.path.realpath(args.output):
        fail("Write the result to a new file; the original stays as it is.")
    # Options added later are read with defaults, so older callers keep working.
    opt = lambda name, default=None: getattr(args, name, default) if getattr(args, name, None) is not None else default
    with Image.open(args.input) as probe_img:
        info = dict(probe_img.info)
        size = ImageOps.exif_transpose(probe_img).size
    look = LOOKS.get(args.look, {}) if args.look else {}
    settings = dict(look.get("set", {}), **develop_values(args.develop))
    if not 0 <= args.soften <= 1:
        fail("--soften is 0 (none) … 1 (the most that still looks like skin); 0.3–0.5 is a natural portrait.")
    locals_ = local_specs(opt("local", []))
    heal = heal_spots(opt("heal", []), size)
    blemishes = opt("blemishes")
    if blemishes is not None and not 0 <= blemishes <= 100:
        fail("--blemishes is the finder's sensitivity, 0..100 (50 by default).")
    wb_pick = numbers(opt("wb_pick"), 2, "--wb-pick") if opt("wb_pick") else None
    if wb_pick and not (0 <= wb_pick[0] < size[0] and 0 <= wb_pick[1] < size[1]):
        fail("--wb-pick %s is outside the photo (%dx%d)." % (opt("wb_pick"), size[0], size[1]))
    crop, id_photo = opt("crop"), opt("id_photo")
    if crop and id_photo:
        fail("Use --crop or --id-photo, not both.")
    if crop and crop not in ASPECTS:
        fail("--crop is one of %s." % ", ".join(ASPECTS))
    if id_photo and id_photo not in ID_PHOTOS:
        fail("--id-photo is one of %s." % ", ".join(ID_PHOTOS))
    if id_photo and (args.look or args.soften > 0 or opt("local") or opt("heal") or blemishes is not None):
        fail("An ID photo must show the person unaltered (the authorities reject retouched photos): no --look, --soften, --local, --heal or --blemishes. Only light, white balance and the framing.")
    # Every photo is developed with LightCraft: its auto settings unless --manual, then the look, the controls and
    # the simple nudges on top. The plain even adjustment (--engine basic) is only for when LightCraft cannot run.
    use_lightcraft = args.engine == "lightcraft"
    if use_lightcraft:
        args.auto = not (args.manual or look.get("manual") or id_photo)
        args.light = "none"
        # A warmer photo is a higher white-balance temperature; the others in LightCraft's own units.
        nudges = {k: v for k, v in (("light.exposure", args.exposure), ("light.contrast", 100.0 * args.contrast),
                                     ("color.saturation", 100.0 * args.saturation), ("wb.temp", 2500.0 * args.warmth)) if v}
        for k, v in look.get("adjust", {}).items():
            nudges[k] = nudges.get(k, 0.0) + v
        # The look's own commands (black and white, a curve) come before the controls, so --develop (e.g. bw.blue)
        # still changes what they set; heal spots come last.
        pre = ([["develop.wbPick", {"x": wb_pick[0] / size[0], "y": wb_pick[1] / size[1]}]] if wb_pick else []) + [list(c) for c in look.get("then", [])]
        post = list(heal)
        if blemishes is not None:
            ensure_face_detector()
            post.append(["spot.findBlemishes", {"sensitivity": blemishes, "maxPerFace": 6}])
    else:
        if settings or args.soften > 0 or args.auto or locals_ or heal or blemishes is not None or wb_pick:
            fail("--auto, --look, --develop, --soften, --local, --heal, --blemishes and --wb-pick need LightCraft; --engine basic only adjusts light and color evenly.")
        if args.light is None:
            args.light = "auto"
        nudges, pre, post = {}, [], []
    need_mask = args.background != "keep"
    need_people = (need_mask or args.light == "auto" or args.soften > 0 or id_photo
                   or any(kind in ("people", "background", "top", "bottom") for kind, _, _ in locals_))
    alpha = subject_mask(args.input, size, args.subject) if need_people else None
    img = load(args.input)
    rgb = np.asarray(img)
    faces = faces_in(img) if (id_photo or crop or any(kind == "faces" for kind, _, _ in locals_)) else []
    if any(kind == "faces" for kind, _, _ in locals_) and not faces:
        fail("Found no face for --local faces; use --local people or radial=X,Y,R instead.")
    developed = None
    if use_lightcraft:
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            chosen = develop(args.input, os.path.join(tmp, "base.png"), args.auto, settings, nudges, pre, post)
            base = np.asarray(load(os.path.join(tmp, "base.png")))
            # LightCraft hands back its pixels in sRGB (with that profile): the result carries LightCraft's profile,
            # never the original's (a Display P3 profile on sRGB pixels would shift every color).
            with Image.open(os.path.join(tmp, "base.png")) as developed_img:
                info = dict(info, icc_profile=developed_img.info.get("icc_profile"))
            if base.shape != rgb.shape:
                fail("LightCraft returned the photo at another size (%dx%d, not %dx%d)." % (base.shape[1], base.shape[0], rgb.shape[1], rgb.shape[0]))
            soft = None
            if args.soften > 0:
                # The same development with less skin texture; its difference is mixed in on the skin alone.
                soft_settings = dict(settings, **{"effects.texture": -60.0 * args.soften, "effects.clarity": -12.0 * args.soften})
                develop(args.input, os.path.join(tmp, "soft.png"), args.auto, soft_settings, nudges, pre, post)
                soft = np.asarray(load(os.path.join(tmp, "soft.png")))
            composite = base
            if locals_:
                # Each region is the same development with its own changes on top, blended in with a soft mask: every
                # pixel still comes from LightCraft's development of the original.
                composite = base.copy()
                for (kind, value, deltas), mask in zip(locals_, local_masks(locals_, img.size, alpha, faces)):
                    layer_nudges = dict(nudges)
                    for k, v in deltas.items():
                        layer_nudges[k] = layer_nudges.get(k, 0.0) + v
                    develop(args.input, os.path.join(tmp, "local.png"), args.auto, settings, layer_nudges, pre, post)
                    layer = np.asarray(load(os.path.join(tmp, "local.png")))
                    for y0 in range(0, base.shape[0], STRIP):
                        y1 = min(base.shape[0], y0 + STRIP)
                        a = rows_of(mask, img.size[0], img.size[1], y0, y1)[..., None]
                        composite[y0:y1] = np.clip(composite[y0:y1] * (1.0 - a) + layer[y0:y1] * a + 0.5, 0, 255).astype(np.uint8)
                    del layer
            if soft is not None:
                skin = skin_mask(rgb, alpha)
                mixed = np.empty_like(composite)
                for y0 in range(0, composite.shape[0], STRIP):
                    a = (skin[y0:y0 + STRIP] * 0.8)[..., None]
                    change = soft[y0:y0 + STRIP].astype(np.float32) - base[y0:y0 + STRIP]
                    mixed[y0:y0 + STRIP] = np.clip(composite[y0:y0 + STRIP] + change * a + 0.5, 0, 255).astype(np.uint8)
                composite = mixed
                del soft, skin
        developed = {"auto": chosen, "set": settings, "look": args.look, "nudge": nudges}
        if wb_pick:
            developed["wbPick"] = wb_pick
        if locals_:
            developed["local"] = [{"region": kind, "value": value, "adjust": deltas} for kind, value, deltas in locals_]
        if heal:
            developed["healed"] = len(heal)
        if blemishes is not None:
            developed["blemishes"] = FOUND.get("blemishes", [])
        rgb = composite
    # The light is judged on the people (when found) from a small copy of the photo.
    probe_scale = 512.0 / max(img.size)
    probe_size = (max(1, int(img.size[0] * probe_scale)), max(1, int(img.size[1] * probe_scale)))
    probe = cv2.resize(rgb, probe_size, interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    weight = cv2.resize(alpha, probe_size, interpolation=cv2.INTER_AREA) if alpha is not None and alpha.mean() > 0.02 else None
    if use_lightcraft:
        adjusted = rgb
    else:
        tables = tone_tables(probe, args.light, args.exposure, args.warmth, args.contrast, weight)
        adjusted = adjust(rgb, tables, args.saturation)
    result = adjusted
    share = None
    if need_mask:
        if alpha.mean() < 0.01:
            fail("Found no people or main subject to keep in this photo; use --background keep.")
        soft_alpha = feather(alpha, img.size)
        shadow = None
        if args.background == "smooth":
            background = smooth_background(adjusted, alpha)
        elif args.background == "studio":
            background, shadow = studio_background(alpha.shape, hex_color(args.color), alpha), contact_shadow(alpha)
        elif args.background == "plain":
            flat = np.array(hex_color(args.color), dtype=np.float32)
            background = lambda y0, y1: np.broadcast_to(flat, (y1 - y0, img.size[0], 3))
        else:
            background, shadow = plate_background(args.background, img.size), contact_shadow(alpha)
        share = float(alpha.mean())
        warnings = cutout_warnings(img, alpha) if args.subject == "people" else []
        preview = os.path.splitext(args.output)[0] + "-cutout.jpg"
        save_cutout_preview(img, soft_alpha, preview)
        result = np.empty_like(adjusted)
        for y0 in range(0, adjusted.shape[0], STRIP):
            y1 = min(adjusted.shape[0], y0 + STRIP)
            a = soft_alpha[y0:y1, :, None]
            bg = background(y0, y1)
            if shadow is not None:
                bg = bg * (1.0 - shadow(y0, y1)[..., None])
            mix = adjusted[y0:y1].astype(np.float32) / 255.0 * a + bg * (1.0 - a)
            result[y0:y1] = np.clip(mix * 255.0 + 0.5, 0, 255).astype(np.uint8)
        del soft_alpha
    # Framing changes last, on the finished photo: a crop of the original's own pixels, never anything added.
    box, id_report = None, None
    if crop:
        box = aspect_crop(img.size, ASPECTS[crop], subject_box(alpha, faces, img.size))
    elif id_photo:
        spec = ID_PHOTOS[id_photo]
        if not faces:
            fail("Found no face for an ID photo; it needs one person facing the camera.")
        if len(faces) > 1:
            fail("Found %d faces; an ID photo has one person alone." % len(faces))
        top = head_top(alpha, faces[0])
        box, target = id_crop(img.size, spec, faces[0], top)
        if box is None:
            fail("The photo has too little room around the head for a %s ID photo (the crop would go past its edges). Ask for a photo with more space above the head and below the shoulders." % id_photo)
        head = (faces[0][1] + faces[0][3] - top) / float(box[3] - box[1])
        id_report = {"spec": id_photo, "printMm": list(spec["mm"]), "pixels": list(spec["px"]), "headShare": round(head, 3),
                     "allowedHeadShare": list(spec["head"]),
                     "note": "The head is measured from the chin to the top of the hair the cut-out found: look at the result. "
                             + ("A replaced background makes this a composite, which several authorities reject (China, Schengen and the UK ask for an unaltered photo): tell the user."
                                if need_mask else "Check that the backdrop is plain and light as the rules ask.")}
    if box is not None:
        result = np.ascontiguousarray(result[box[1]:box[3], box[0]:box[2]])
        if id_photo:
            result = cv2.resize(result, tuple(ID_PHOTOS[id_photo]["px"]), interpolation=cv2.INTER_AREA)
            spec = ID_PHOTOS[id_photo]
            info = dict(info, dpi=(round(spec["px"][0] / (spec["mm"][0] / 25.4)), round(spec["px"][1] / (spec["mm"][1] / 25.4))))
    save(result, args.output, info)
    report = {"ok": True, "input": args.input, "output": args.output, "size": [int(result.shape[1]), int(result.shape[0])],
         "background": args.background if args.background in ("keep", "smooth", "studio", "plain") else "plate",
         "subjectShare": round(share, 3) if need_mask else (round(float(alpha.mean()), 3) if alpha is not None else None),
         "params": {k: getattr(args, k, None) for k in ("engine", "manual", "look", "develop", "soften", "exposure", "warmth", "contrast",
                                                        "saturation", "background", "subject", "color", "local", "heal", "blemishes",
                                                        "wb_pick", "crop", "id_photo")},
         "lightcraft": developed,
         # One item of the compare block the reply shows the photo in (the original beside the result).
         "compare": {"before": args.input, "after": args.output}}
    if box is not None:
        report["crop"] = list(box)
        report["check"] = "check %s %s --crop %s" % (args.input, args.output, ",".join(str(v) for v in box))
    if id_report:
        report["idPhoto"] = id_report
    if need_mask:
        report["cutout"] = preview
        report["warnings"] = warnings
        report["next"] = ("Look at the cut-out (the kept people on grey) and the result before going on: whole people, nothing of them left behind, no background stuck to them."
                          if not warnings else "The cut-out looks wrong: " + " ".join(warnings) + " Look at it; if a person is cut, use --background keep (light and color only) instead of delivering this.")
    out(report)


def faces_in(img):
    """Face boxes (x, y, w, h) in the photo, largest first, from OpenCV's YuNet detector (confident ones only)."""
    import cv2
    import numpy as np
    scale = min(1.0, 1280.0 / max(img.size))
    size = (max(1, int(img.size[0] * scale)), max(1, int(img.size[1] * scale)))
    bgr = cv2.cvtColor(np.asarray(img.resize(size) if scale < 1 else img), cv2.COLOR_RGB2BGR)
    detector = cv2.FaceDetectorYN.create(face_model(), "", size, 0.8, 0.3, 50)
    _, found = detector.detect(bgr)
    boxes = [[int(f[0] / scale), int(f[1] / scale), int(f[2] / scale), int(f[3] / scale)] for f in (found if found is not None else [])]
    boxes = [[max(0, x), max(0, y), w, h] for x, y, w, h in boxes if w > 0 and h > 0]
    return sorted(boxes, key=lambda b: -b[2] * b[3])[:6]


def detail_similarity(a, b):
    """How closely the fine detail (edges, texture) of two crops matches, 1 for the same, ignoring overall light and color."""
    import cv2
    import numpy as np
    def detail(x):
        g = cv2.cvtColor((x * 255).astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float32)
        g = cv2.resize(g, (256, 256), interpolation=cv2.INTER_AREA)
        hp = g - cv2.GaussianBlur(g, (0, 0), 3)
        return (hp - hp.mean()) / (hp.std() + 1e-6)
    da, db = detail(a), detail(b)
    return float((da * db).mean())


def cmd_check(args):
    import numpy as np
    from PIL import Image, ImageDraw
    original, edited = load(args.original), load(args.edited)
    full_size = original.size
    if getattr(args, "crop", None):
        # retouch cropped it (--crop, --id-photo): compare with that part of the original. Face boxes stay in the
        # original's coordinates and are taken from the cropped part.
        x0, y0, x1, y1 = [int(v) for v in numbers(args.crop, 4, "--crop")]
        if not (0 <= x0 < x1 <= original.size[0] and 0 <= y0 < y1 <= original.size[1]):
            return out({"ok": False, "message": "--crop %s is not inside the original (%dx%d); pass the crop retouch printed." % (args.crop, original.size[0], original.size[1])})
        original = original.crop((x0, y0, x1, y1))
        if args.box:
            args.box = ["%d,%d,%s" % (int(b.split(",")[0]) - x0, int(b.split(",")[1]) - y0, ",".join(b.split(",")[2:])) for b in args.box]
    reframed = original.size != edited.size
    if abs(original.size[0] / original.size[1] - edited.size[0] / edited.size[1]) > 0.01:
        return out({"ok": False, "framing": "changed", "message": "The edited photo has a different shape than the original: it was cropped or redrawn. If retouch cropped it (--crop, --id-photo), pass its crop: check <original> <result> --crop x0,y0,x1,y1. Otherwise retouch from the original without changing its framing."})
    if reframed:
        edited = edited.resize(original.size)
    boxes = [list(map(int, b.split(","))) for b in args.box] if args.box else faces_in(original)
    source = "given" if args.box else "faces"
    skipped = []
    marked = marked_area(args.markup, full_size) if getattr(args, "markup", None) and not getattr(args, "crop", None) else None

    def leave_out_marked(found):
        # merge took the marked part from the AI on purpose (a person or a thing removed or changed there): only the rest counts.
        if marked is None:
            return found
        skipped.extend(b for b in found if marked[b[1]:b[1] + b[3], b[0]:b[0] + b[2]].any())
        return [b for b in found if b not in skipped]

    boxes = leave_out_marked(boxes)
    if skipped and not boxes:
        return out({"ok": True, "regions": [], "skipped": skipped, "compared": source,
                    "message": "Every face found is inside the marked part, which was changed on purpose; look at the result yourself."})
    if not boxes:
        # No face found (a profile, sunglasses, a hand over it): the top of the people stands in for the head.
        alpha = subject_mask(args.original, full_size)
        if getattr(args, "crop", None):
            alpha = alpha[y0:y1, x0:x1]
        ys, xs = np.where(alpha > 0.5)
        if not ys.size:
            return out({"ok": False, "message": "Found no face or person to compare; pass the face position with --box x,y,w,h."})
        x0, x1, y0, y1 = xs.min(), xs.max(), ys.min(), ys.max()
        boxes = leave_out_marked([[int(x0), int(y0), int(x1 - x0), int(max(1, (y1 - y0) * 0.4))]])
        source = "people"
        if not boxes:
            return out({"ok": True, "regions": [], "skipped": skipped, "compared": source,
                        "message": "No face found, and the people or subject are inside the marked part, which was changed on purpose; look at the result yourself."})
    regions, crops = [], []
    W, H = original.size
    for (x, y, w, h) in boxes:
        m = int(max(w, h) * 0.15)
        x0, y0, x1, y1 = max(0, x - m), max(0, y - m), min(W, x + w + m), min(H, y + h + m)
        # The measure looks only inside the face (never at hair edges or the background around it, which a new
        # background rightly changes); the sheet shows a margin around it.
        inner = (x + w // 10, y + h // 10, x + w - w // 10, y + h - h // 10)
        ca, cb = to_float(original.crop(inner)), to_float(edited.crop(inner))
        sim = detail_similarity(ca, cb)
        regions.append({"box": [x, y, w, h], "similarity": round(sim, 3), "redrawn": sim < SIMILAR})
        crops.append((original.crop((x0, y0, x1, y1)), edited.crop((x0, y0, x1, y1))))
    sheet_path = args.output or os.path.splitext(args.edited)[0] + "-check.png"
    tiles = []
    for left, right in crops:
        height = 420
        lw, rw = max(1, int(left.width * height / left.height)), max(1, int(right.width * height / right.height))
        tile = Image.new("RGB", (lw + rw + 12, height + 28), (255, 255, 255))
        tile.paste(left.resize((lw, height)), (0, 28))
        tile.paste(right.resize((rw, height)), (lw + 12, 28))
        draw = ImageDraw.Draw(tile)
        draw.text((6, 6), "original", fill=(60, 60, 60))
        draw.text((lw + 18, 6), "edited", fill=(60, 60, 60))
        tiles.append(tile)
    sheet = Image.new("RGB", (max(t.width for t in tiles), sum(t.height + 10 for t in tiles)), (255, 255, 255))
    y = 0
    for t in tiles:
        sheet.paste(t, (0, y))
        y += t.height + 10
    os.makedirs(os.path.dirname(os.path.abspath(sheet_path)) or ".", exist_ok=True)
    sheet.save(sheet_path)
    ok = not any(r["redrawn"] for r in regions)
    out({"ok": ok, "regions": regions, **({"skipped": skipped} if skipped else {}), "compared": source, "resized": reframed, "sheet": sheet_path,
         "message": "The faces keep the original detail." if ok else
         "A face was redrawn (its detail no longer matches the original; redrawn faces also come out with patches of color): redo this photo from the original with retouch (do not edit the edited one), and do not deliver it as is."})


# ---------- one marked part changed by AI (image_generate with a markup layer), merged back onto the original ----------

# What image_generate gets: the photo upright, at most this long (the model works at about 1.5 megapixels anyway and
# refuses more than 16 megapixels), and an annotation layer of the same size.
AI_SIDE = 3072
MARK_RGBA = (255, 40, 40, 255)


def mark_shapes(args, size):
    """The shapes --circle, --box and --lasso give, in the original's pixels, checked against its size."""
    W, H = size
    shapes = []
    for c in args.circle or []:
        x, y, r = numbers(c, 3, "--circle")
        shapes.append(("circle", x, y, r))
    for b in args.box or []:
        x0, y0, x1, y1 = numbers(b, 4, "--box")
        shapes.append(("box", min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)))
    for l in args.lasso or []:
        vals = [v for v in str(l).replace(" ", ",").split(",") if v]
        try:
            pts = [float(v) for v in vals]
        except ValueError:
            fail("--lasso takes x,y pairs (got %r)." % l)
        if len(pts) < 6 or len(pts) % 2:
            fail("--lasso takes at least three x,y points around the part (got %r)." % l)
        shapes.append(("lasso", list(zip(pts[0::2], pts[1::2]))))
    if not shapes:
        fail("Mark the part to change with --circle X,Y,R, --box X0,Y0,X1,Y1 or --lasso X,Y,X,Y,… (pixels of the original).")
    for s in shapes:
        xs = [p[0] for p in s[1]] if s[0] == "lasso" else ([s[1] - s[3], s[1] + s[3]] if s[0] == "circle" else [s[1], s[3]])
        ys = [p[1] for p in s[1]] if s[0] == "lasso" else ([s[2] - s[3], s[2] + s[3]] if s[0] == "circle" else [s[2], s[4]])
        if max(xs) < 0 or max(ys) < 0 or min(xs) > W or min(ys) > H:
            fail("A marked shape lies outside the photo (%dx%d): use pixels of the original." % (W, H))
    return shapes


def draw_marks(shapes, size, scale, fill=False):
    """The shapes drawn on a transparent layer of the given size: outlines (what the model reads), or filled."""
    from PIL import Image, ImageDraw
    layer = Image.new("RGBA", size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    width = max(4, round(max(size) / 180))
    for s in shapes:
        if s[0] == "circle":
            _, x, y, r = s
            box = [(x - r) * scale, (y - r) * scale, (x + r) * scale, (y + r) * scale]
            draw.ellipse(box, fill=MARK_RGBA if fill else None, outline=MARK_RGBA, width=width)
        elif s[0] == "box":
            _, x0, y0, x1, y1 = s
            draw.rectangle([x0 * scale, y0 * scale, x1 * scale, y1 * scale], fill=MARK_RGBA if fill else None, outline=MARK_RGBA, width=width)
        else:
            pts = [(x * scale, y * scale) for x, y in s[1]]
            if fill:
                draw.polygon(pts, fill=MARK_RGBA)
            draw.line(pts + [pts[0]], fill=MARK_RGBA, width=width, joint="curve")
    return layer


def cmd_markup(args):
    from PIL import Image
    img = load(args.input)
    W, H = img.size
    shapes = mark_shapes(args, (W, H))
    scale = min(1.0, AI_SIDE / max(W, H))
    size = (max(16, round(W * scale)), max(16, round(H * scale)))
    stem = os.path.splitext(args.output or os.path.join(os.path.dirname(os.path.abspath(args.input)), os.path.basename(os.path.splitext(args.input)[0])))[0]
    stem = stem[:-7] if stem.endswith("-markup") else stem
    ai_input, layer_path, preview_path = stem + "-ai-input.jpg", stem + "-markup.png", stem + "-markup-preview.jpg"
    os.makedirs(os.path.dirname(os.path.abspath(layer_path)) or ".", exist_ok=True)
    work = img.resize(size, Image.LANCZOS) if size != (W, H) else img
    work.save(ai_input, quality=95, subsampling=0)
    layer = draw_marks(shapes, size, scale)
    layer.save(layer_path)
    preview = work.convert("RGBA")
    preview.alpha_composite(layer)
    preview.convert("RGB").resize((max(1, round(size[0] * 1024 / max(size))), max(1, round(size[1] * 1024 / max(size))))).save(preview_path, quality=85)
    out({"ok": True, "input": ai_input, "markup": layer_path, "preview": preview_path, "size": [W, H],
         "next": "Look at the preview: the marks must cover all of what should change (with a little margin) and nothing of the people who stay. "
                 "Then image_generate with reference_paths [input], markup_path markup, complexity low and a prompt that says what to change inside the marks, what stays, and to remove the marks; "
                 "then merge %s <the image_generate result> --markup %s -o <result>.jpg." % (args.input, layer_path)})


def marked_area(layer_path, size):
    """The marked part as a 0/1 array at size (w, h): the outlines and everything they enclose."""
    import cv2
    import numpy as np
    from PIL import Image
    if not os.path.isfile(layer_path):
        fail("No such markup layer: " + layer_path)
    alpha = np.asarray(Image.open(layer_path).convert("RGBA").resize(size, Image.NEAREST))[:, :, 3] > 127
    if not alpha.any():
        fail("The markup layer %s has no marks." % layer_path)
    free = np.pad((~alpha).astype(np.uint8), 1, constant_values=1)
    cv2.floodFill(free, np.zeros((free.shape[0] + 2, free.shape[1] + 2), np.uint8), (0, 0), 2)
    return (free[1:-1, 1:-1] != 2).astype(np.uint8)


def cmd_merge(args):
    """Take only what the AI changed in and around the marked part; every other pixel stays the original's."""
    import cv2
    import numpy as np
    from PIL import Image
    original, edited = load(args.original), load(args.edited)
    W, H = original.size
    if abs(edited.size[0] / edited.size[1] - W / H) > 0.02:
        fail("The AI result has a different shape (%dx%d) than the original (%dx%d): it was cropped or reframed, so it cannot be merged. "
             "Run image_generate again on markup's input and say to keep the framing." % (edited.size[0], edited.size[1], W, H))
    long_edge = max(W, H)
    # The mask is worked out on a copy at most 1600 pixels long; the merge itself is at full size.
    s = min(1.0, 1600.0 / long_edge)
    ws, hs = max(1, round(W * s)), max(1, round(H * s))
    a = np.asarray(original.resize((ws, hs), Image.BILINEAR), dtype=np.float32) / 255.0
    b = np.asarray(edited.resize((ws, hs), Image.BILINEAR), dtype=np.float32) / 255.0
    marks = marked_area(args.markup, (ws, hs))
    px = lambda share: max(1, round(max(ws, hs) * share))
    disk = lambda r: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))
    near = cv2.dilate(marks, disk(px(0.015)))
    # Nothing is taken from the AI farther than this from the marks: what it changed beyond is reported, not merged.
    allowed = cv2.dilate(marks, disk(px(0.05)))
    # The model redraws the whole picture a little: take out its overall shift of color before looking for real changes.
    shift = np.median((b - a)[near == 0], axis=0) if (near == 0).any() else np.zeros(3, np.float32)
    diff = cv2.GaussianBlur(np.abs(b - shift - a).max(axis=2), (0, 0), max(1.0, px(0.002)))
    # Clear changes that reach the marks, grown into the fainter changes joined to them, plus the small pieces the model
    # changed close by (a flower head past the circle), all near the marks: never the parts of the marks the model left
    # as they were.
    strong = cv2.morphologyEx((diff > args.threshold).astype(np.uint8), cv2.MORPH_CLOSE, disk(px(0.004)))
    count, labels = cv2.connectedComponents(strong)
    touching = np.unique(labels[(near > 0) & (strong > 0)])
    seed = np.isin(labels, touching[touching > 0]).astype(np.uint8)
    faint = cv2.morphologyEx((diff > args.threshold / 2).astype(np.uint8), cv2.MORPH_CLOSE, disk(px(0.004)))
    count, labels = cv2.connectedComponents(faint | seed)
    grown = (np.isin(labels, np.unique(labels[seed > 0])) & (allowed > 0)).astype(np.uint8) if seed.any() else seed
    count, labels = cv2.connectedComponents(strong)
    close_by = np.unique(labels[(cv2.dilate(grown, disk(px(0.03))) > 0) & (strong > 0)])
    region = (grown | np.isin(labels, close_by[close_by > 0])) & (allowed > 0)
    region = cv2.dilate(region.astype(np.uint8), disk(px(0.008)))
    beyond = float(((strong > 0) & (cv2.dilate(allowed, disk(px(0.01))) == 0)).mean())
    # People the marks do not touch stay the original's whole (clothes, hands, hair), not just their faces.
    people = (subject_mask(args.original, (ws, hs)) > 0.5).astype(np.uint8)
    count, labels = cv2.connectedComponents(people)
    kept = np.zeros_like(region)
    kept_people = 0
    for label in range(1, count):
        person = labels == label
        if person.sum() < 0.002 * ws * hs or (person & (near > 0)).any():
            continue
        guard = cv2.dilate(person.astype(np.uint8), disk(px(0.006))) > 0
        if (region > 0)[guard].any():
            kept_people += 1
        kept[guard] = 1
    # Faces away from the marks stay the original's, whatever the model did to them.
    protected = 0
    for (x, y, w, h) in faces_in(original):
        x0, y0, x1, y1 = [round(v * s) for v in (x - 0.2 * w, y - 0.2 * h, x + 1.2 * w, y + 1.2 * h)]
        x0, y0 = max(0, x0), max(0, y0)
        if marks[y0:y1, x0:x1].any():
            continue
        if region[y0:y1, x0:x1].any():
            protected += 1
        kept[y0:y1, x0:x1] = 1
    region[kept > 0] = 0
    marked_share, changed_share = float(marks.mean()), float(region.mean())
    warnings = []
    if not seed.any():
        warnings.append("The AI result shows no change at the marks.")
    if beyond > 0.01:
        warnings.append("The AI also clearly changed %.0f%% of the photo away from the marks, which was left as the original: if that belongs to the change (the rest of an object reaching past the marks), run markup again with marks around all of it and merge this same AI result with the new layer; otherwise it is the model drifting, which is fine." % (100 * beyond))
    # Match the new part's color to the original just around it, place by place (light falls off across a wall), so
    # the seam does not show: the difference along a ring outside the part, spread smoothly over the part.
    ring = ((cv2.dilate(region, disk(px(0.02))) > 0) & (region == 0)).astype(np.float32)
    sigma = max(2.0, px(0.04))
    weight = cv2.GaussianBlur(ring, (0, 0), sigma)
    overall = (a - b)[ring > 0].mean(axis=0) if ring.any() else np.zeros(3, np.float32)
    local = cv2.GaussianBlur((a - b) * ring[:, :, None], (0, 0), sigma) / np.maximum(weight, 1e-6)[:, :, None]
    blend = np.clip(weight / 0.05, 0, 1)[:, :, None]
    offset = local * blend + overall * (1 - blend)
    soft = cv2.GaussianBlur(region.astype(np.float32), (0, 0), max(1.0, px(0.008)))
    soft[kept > 0] = 0  # the soft edge never reaches into a kept person or face
    mask = cv2.resize(soft, (W, H), interpolation=cv2.INTER_LINEAR)
    offset = cv2.resize(offset.astype(np.float32), (W, H), interpolation=cv2.INTER_LINEAR) * 255.0
    big = np.asarray(edited.resize((W, H), Image.LANCZOS) if edited.size != (W, H) else edited)
    base = np.asarray(original)
    result = base.copy()
    for y0 in range(0, H, STRIP):
        y1 = min(H, y0 + STRIP)
        m = mask[y0:y1, :, None]
        if not m.any():
            continue
        o = base[y0:y1].astype(np.float32)
        result[y0:y1] = np.clip(o + (big[y0:y1].astype(np.float32) + offset[y0:y1] - o) * m, 0, 255).astype(np.uint8)
    info = dict(Image.open(args.original).info)
    save(result, args.output, info)
    preview_path = os.path.splitext(args.output)[0] + "-merged-part.jpg"
    view = (a * 255).astype(np.uint8).copy()
    view[soft > 0.5] = (0.5 * view[soft > 0.5] + 0.5 * np.array([255, 60, 60])).astype(np.uint8)
    Image.fromarray(view).save(preview_path, quality=85)
    out({"ok": not warnings, "output": args.output, "size": [W, H], "preview": preview_path,
         "markedShare": round(marked_share, 3), "mergedShare": round(changed_share, 3), "keptPeople": kept_people, "keptFaces": protected, "warnings": warnings,
         "check": "check %s %s --markup %s" % (args.original, args.output, args.markup),
         "compare": {"before": args.original, "after": args.output},
         "next": ("Look at the result and the preview (the merged part in red): the change is whole, no half objects or ghosts at its edge, no seam. Then run check."
                  if not warnings else " ".join(warnings) + " Look at the result and the preview (the merged part in red) before going on.")})

def main():
    p = argparse.ArgumentParser(prog="pa-photo", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("setup", help="Install the photo tools (also done after the sandbox starts)")
    r = sub.add_parser("retouch", help="Retouch a real photo from the original: light, color and background, people kept as photographed")
    r.add_argument("input", help="The ORIGINAL photo (the user's upload), never an earlier result")
    r.add_argument("-o", "--output", required=True, help="Where to save the result (.png or .jpg) in this task's folder")
    r.add_argument("--engine", choices=["lightcraft", "basic"], default="lightcraft", help="lightcraft (default: every photo is developed with LightCraft); basic only when LightCraft cannot be installed")
    r.add_argument("--manual", action="store_true", help="Start from the photo as shot instead of LightCraft's auto settings")
    r.add_argument("--auto", action="store_true", help=argparse.SUPPRESS)
    r.add_argument("--look", choices=sorted(LOOKS), help="A starting point: bright (lift the people and shadows), clear (less haze, more depth), sky (bring back a bright sky and deepen its blue), warm (a warm soft portrait), film (soft matte film tones and fine grain), clean (clean commercial whites, crisp), mono (black and white), night (keeps a night dark, holds lights back, less noise; starts from the photo as shot)")
    r.add_argument("--develop", action="append", metavar="CONTROL=VALUE", help="Any LightCraft develop control, repeatable, e.g. light.shadows=40 effects.dehaze=15 mixer.orange.sat=-5 (applied after --auto and --look)")
    r.add_argument("--soften", type=float, default=0.0, help="Soften skin only (0 none … 1 most; 0.3–0.5 natural); eyes, brows, lips and hair stay sharp")
    r.add_argument("--light", choices=["auto", "none"], default=None, help="--engine basic: the plain even brightening of the people's mid-tones (auto by default)")
    r.add_argument("--exposure", type=float, default=0.0, help="More or less exposure in stops on top of the rest, e.g. 0.3 brighter, -0.2 darker")
    r.add_argument("--warmth", type=float, default=0.0, help="-1 cooler … 1 warmer (white balance); 0.3 is a soft warm studio tone")
    r.add_argument("--contrast", type=float, default=0.0, help="-1 flatter … 1 punchier on top of the rest; 0.15 is a light lift")
    r.add_argument("--saturation", type=float, default=0.0, help="-1 grey … 1 vivid on top of the rest; keep within ±0.2 for skin")
    r.add_argument("--wb-pick", metavar="X,Y", help="White balance from a neutral point (grey or white with detail, pixels in the original), e.g. a white wall or a grey shirt; never skin")
    r.add_argument("--local", nargs="+", action="append", metavar="REGION CONTROL=DELTA",
                   help="Change one region only, on top of the rest, repeatable: REGION is people | background | faces | top=F | bottom=F (a gradient fading out F of the way down/up, people left out) | radial=X,Y,R (pixels); then LightCraft controls as changes, e.g. --local faces light.exposure=0.3 light.shadows=15")
    r.add_argument("--heal", action="append", metavar="X,Y,R", help="Heal one small spot (a blemish, a crumb, dust), center and radius in pixels of the original, repeatable; at most 2%% of the long edge")
    r.add_argument("--blemishes", type=float, nargs="?", const=50.0, help="Let LightCraft find and heal small dark or red spots on faces (sensitivity 0..100, 50 if omitted; at most 6 a face; moles and freckles in clusters are left)")
    r.add_argument("--crop", help="Crop to an aspect ratio around the people: %s" % " ".join(ASPECTS))
    r.add_argument("--id-photo", help="Crop and size an ID photo by official head-size rules: %s (one person; use with --background plain --color #FFFFFF when the backdrop is not already plain)" % " ".join(ID_PHOTOS))
    r.add_argument("--background", default="keep", help="keep (default) | smooth (iron out wrinkles in the photo's own backdrop) | studio (a seamless studio sweep in --color) | plain (one flat --color, for ID photos and product cut-outs) | a path to a background picture")
    r.add_argument("--subject", choices=sorted(MODELS_BY_SUBJECT), default="people", help="What to keep in front of a new background: people (default: everyone, their clothes and what they hold) or any (a product, a pet, an object)")
    r.add_argument("--color", default=STUDIO, help="Studio backdrop color #RRGGBB (default warm cream %s)" % STUDIO)
    c = sub.add_parser("check", help="Compare the faces of an edited photo with the original before delivering it")
    c.add_argument("original")
    c.add_argument("edited")
    c.add_argument("-o", "--output", help="Where to save the side-by-side sheet (default next to the edited photo)")
    c.add_argument("--box", action="append", help="A face to compare, x,y,w,h in the original (repeatable); default: found automatically")
    c.add_argument("--crop", help="x0,y0,x1,y1: the part of the original a cropped result shows (retouch prints it as crop)")
    c.add_argument("--markup", help="The markup layer of a merge: faces inside the marked part were changed on purpose and are left out")
    k = sub.add_parser("markup", help="Mark the part of a real photo the AI may change: writes image_generate's input (the photo upright, smaller) and its annotation layer")
    k.add_argument("input", help="The ORIGINAL photo")
    k.add_argument("-o", "--output", help="Where to save the layer (<name>-markup.png; the input copy and a preview go next to it); default next to the photo")
    k.add_argument("--circle", action="append", metavar="X,Y,R", help="A circle around the part, center and radius in pixels of the original (repeatable)")
    k.add_argument("--box", action="append", metavar="X0,Y0,X1,Y1", help="A rectangle around the part, in pixels of the original (repeatable)")
    k.add_argument("--lasso", action="append", metavar="X,Y,X,Y,…", help="A closed outline around the part, at least three points in pixels of the original (repeatable)")
    g = sub.add_parser("merge", help="Put only the AI's change of the marked part onto the original; every other pixel stays the original's")
    g.add_argument("original", help="The ORIGINAL photo (the one markup was run on)")
    g.add_argument("edited", help="image_generate's result for markup's input and layer")
    g.add_argument("--markup", required=True, help="The layer markup wrote")
    g.add_argument("-o", "--output", required=True, help="Where to save the result (.jpg) in this task's folder")
    g.add_argument("--threshold", type=float, default=0.08, help=argparse.SUPPRESS)
    m = sub.add_parser("_mask", help=argparse.SUPPRESS)
    m.add_argument("input")
    m.add_argument("output")
    m.add_argument("subject", choices=sorted(MODELS_BY_SUBJECT))
    args = p.parse_args()
    if args.cmd == "setup":
        return cmd_setup(args)
    in_venv()
    return {"retouch": cmd_retouch, "check": cmd_check, "markup": cmd_markup, "merge": cmd_merge, "_mask": cmd_mask}[args.cmd](args)


if __name__ == "__main__":
    main()
