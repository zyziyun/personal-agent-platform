# LightCraft controls and the engine itself

Read when you need a control beyond the common ones in SKILL.md, a RAW or HEIC original, or an export retouch does not
offer. Checked against the bundled LightCraft 0.14.0 (`controls --json`, `commands --json`, real runs) on 2026-10-31. Do
not update or install another copy for ordinary retouching.

```bash
L=/home/gem/.codex/tools/pa-photo/lightcraft-0.14.0/bin/lightcraft-cli
$L controls --json      # every control: id, range, default
$L commands --json      # every command and its parameters
```

## Controls (`--develop ID=VALUE` sets; `--local REGION ID=DELTA` changes from there)

| Control | Range | Gentle start, what to watch |
|---|---|---|
| `light.exposure` | −5…5 EV | ±0.1–0.4; a dark subject under a good sky is a `--local` job |
| `light.contrast` | −100…100 | ±5–15; check skin and shadows |
| `light.highlights` | −100…100 | −15…−40 where highlights still hold detail; −60…−80 only for skies and white clothes |
| `light.shadows` | −100…100 | +10…+30, more only with noise checked |
| `light.whites` / `light.blacks` | −100…100 | ±5–15; do not force the histogram to touch both ends |
| `wb.temp` | 2000…50000 (K) | as shot ≈ 6500 on a JPEG; `--warmth 0.1` ≈ +250. Use `--wb-pick` for a neutral |
| `wb.tint` | −150…150 | small: green ↔ magenta |
| `color.vibrance` / `color.saturation` | −100…100 | ±5–10; vibrance is not a skin protector |
| `effects.dehaze` | −100…100 | +3…+15; keep the air between near and far |
| `effects.clarity` / `effects.texture` | −100…100 | landscapes +3…+10; never plus on babies' skin; skin softening is `--soften` |
| `mixer.<red|orange|yellow|green|aqua|blue|purple|magenta>.<hue|sat|lum>` | −100…100 | small steps; check everything of that color |
| `grading.<shadows|midtones|highlights|global>.hue` / `.sat` / `.lum` | hue 0…360, sat 0…100, lum −100…100 | sat 5–15 is visible; see [looks-and-grading.md](looks-and-grading.md) |
| `grading.blending` / `grading.balance` | 0…100 (50) / −100…100 | blending 0 keeps the ranges apart; balance left = more counts as shadow |
| `curve.highlights/lights/darks/shadows` | −100…100 | the parametric tone curve |
| `vignette.amount` (+ midpoint, roundness, feather) | −100…100 | −5…−15 for a quiet edge; never on ID or product photos |
| `grain.amount` / `.size` / `.roughness` | 0…100 | 5–15 for film; judge at 100 % |
| `detail.nrLuminance` / `detail.nrColor` | 0…100 | 10–30 / 15–40 when there is noise; more turns faces to wax |
| `detail.sharpenAmount` | 0…150 | 10–40; phone photos are often sharpened already |
| `detail.sharpenRadius` / `.sharpenDetail` / `.sharpenMasking` | 0.5…3 / 0…100 / 0…100 | masking 40–60 keeps smooth areas (skin, sky) unsharpened |
| `optics.defringePurple` / `optics.defringeGreen` | 0…20 | only for real fringes; real purple or green objects lose color too |
| `geometry.*`, `crop.angle` | | change the framing; retouch does not use them (the face check compares unchanged framing) |

`--soften` is the wrapper's 0…1 strength (a second development with less texture, mixed in on skin only), not a
LightCraft control.

## What retouch does with LightCraft

Every development runs from the original: auto (unless `--manual`), `--wb-pick`, the look and `--develop` values,
the nudges (`--exposure`, `--warmth`, `--contrast`, `--saturation`), then the look's commands (black and white, curve) and
heal spots. Each `--local` region is one more development with its changes added, blended in with a soft mask; the
result is sRGB with LightCraft's profile.

## The engine directly (only when retouch cannot)

Use the same binary, one `run` per photo (separate runs do not share edits), outputs in the task folder, temporary files
in its `.tmp/`; give the run `XDG_CONFIG_HOME=/home/gem/.codex/tools/pa-photo/lightcraft-config` so it uses the tool's
own settings.

```bash
$L run --import "<original>" develop.auto \
  mask.add '{"kind":"linear","start":[0.5,0.0],"end":[0.5,0.45],"name":"sky"}' \
  mask.adjust '{"values":{"exposure":-0.3,"highlights":-30}}' \
  app.export '{"path":"<task>/<name>.jpg","format":"jpeg","longEdge":0,"quality":95,"colorSpace":"srgb","metadata":"none"}'
```

- `app.export` defaults to a 3000 px long edge: always pass `longEdge: 0` for full size. Formats: jpeg, png, tiff, webp,
  avif, jxl; `colorSpace: srgb|displayP3|adobeRgb|proPhoto|rec2020`, `bitDepth` 8/16 for png/tiff.
- Masks without models: `linear` (`start`/`end`, normalized), `radial` (`center`, `rx`, `ry`, `angle`, `feather`), `brush`,
  `luminanceRange`, `colorRange`; combine with `mask.addComponent` (`op: add|subtract|intersect`). `mask.adjust` takes
  local keys (`exposure`, `contrast`, `highlights`, `shadows`, `whites`, `blacks`, `temp`, `tint`, `texture`, `clarity`,
  `dehaze`, `saturation`, …), not the global control ids. A linear mask is not a sky mask: it covers mountains and people
  too unless subtracted.
- `object` and `prompt` masks need the SAM 3 model (about 3.4 GB, Meta's licence, not installed); do not download it.
  `sky` and `subject` run without it but are rough here: in a test the sky mask also darkened the upper mountains. Look at
  the effect with a strong value first; retouch's own cut-out (`--local people|background`) and `top=F` are the tested
  ways.
- `spot.add {mode: heal|clone|fill, points, size}` (size ≈ the spot's diameter as a share of the long edge);
  `develop.wbPick {x, y}`; `crop.autoStraighten`, `geometry.upright {mode}` change the framing.
- RAW and HEIC: retouch reads with Pillow first; a RAW it cannot open may still develop in LightCraft. Say whether the
  full RAW or only its embedded preview was developed; a preview is not a RAW recovery.

A direct run still needs the face `check` and your own look before delivery.
