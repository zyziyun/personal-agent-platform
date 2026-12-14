# Scene playbook

Read when the photo is one of these kinds. Values are gentle starting points to judge on the result, not presets or
"best" values from the sources. `R` means `python3 /home/gem/.codex/tools/pa-photo/pa-photo.py retouch <original> -o <out>.jpg`.
Source numbers refer to [sources.md](sources.md).

## Babies, children, family

- Goal: soft, natural, with volume; the expression, fine hair, lashes, catchlights, creases and natural redness stay.
- Skin: usually no softening; if wanted `--soften 0.1–0.25`. Never adult values, never clarity or texture plus on babies.
- Red patches: `--develop mixer.red.sat=-8 --develop mixer.red.lum=5` (moves all reds, so check clothes and lips).
  Yellowish skin: a slight magenta tint (`--develop wb.tint=5`) or `mixer.orange.sat=-5`, checked against a neutral white.
  Never present an edit as a health judgement (jaundice is for a doctor). [S22]
- Fix only what is clearly a flaw: a scratch, a milk spot, a crumb (`--heal`). Birthmarks and moles stay. [S23]
- Adults and the baby in one frame: the baby's skin decides `--soften`; keep the hands that hold the baby whole.
- Example: `R --soften 0.2 --look bright`

## Adult portraits, couples, groups

- Main light and overall skin tone first, then local fixes ([local-retouch.md](local-retouch.md)).
- Skin too orange or green-orange: a small `mixer.orange.sat=-5…-10` and `mixer.orange.hue=-5` (toward red); larger
  pushes look painted. [S1]
- Every person has their own skin tone and light; do not make all faces the same.
- Eyes and teeth: leave them unless asked; never bright white eyes or teeth (they look fake, and changing how someone
  looks needs their consent). [S6, S8]
- Background separation: `--local background light.exposure=-0.2` or `effects.clarity=-10`, or a slightly cooler
  background (`wb.temp=-300`) against warm skin. [S1]
- Example: `R --soften 0.35 --look warm --blemishes`

## Backlit, window light

- Decide first: an intended silhouette, or a face that is really too dark.
- Lift the face, not the sky: `--local faces light.exposure=0.3–0.6 light.shadows=20` (or `people`). Keep the rim light.
- Check the lifted shadows for colored noise and a grey face; dark areas with no detail stay dark. [S15]
- Example: `R --manual --local faces light.exposure=0.5 light.shadows=20 --develop light.highlights=-30`

## Landscapes, sea, sunsets, haze

- Pick the subject (light, ridge, clouds, water, foreground) and keep the time of day.
- If the original is well exposed, `--manual`: auto darkens bright landscapes and turns them grey.
- Sky: `--local top=0.35–0.5 light.highlights=-30…-50 mixer.blue.sat=10 mixer.blue.lum=-10` (fades out by that share of
  the height; people are left out). Check that ridges, trees and buildings at the horizon do not darken in a band; lower
  F if they do. [S16]
- Foreground: `--local bottom=0.3 light.shadows=20 wb.temp=200`. [S16]
- Sunset glow: keep the warmth; exposure down to protect the sky, shadows and blacks up; the sun disc may stay clipped. [S15]
- Dehaze sparingly (5–15): it adds contrast and saturation fast and removes the air between near and far. Haze and fog
  may stay. [S17]
- Sea: keep reflections and texture, not everything deep blue. Foliage: no fluorescent green.
- Example: `R --manual --develop effects.dehaze=8 --develop color.vibrance=10 --local top=0.35 light.highlights=-35 mixer.blue.sat=12 mixer.blue.lum=-10`

## Night, low light, stage, stars

- `--look night` (starts from the photo as shot, holds lights back, cleans noise). Keep the dark sky, light colors and
  black level; lift only the subject.
- Noise: color noise first (`detail.nrColor` 25–50), then luminance (`detail.nrLuminance` 15–35); more turns skin and
  stone to wax. Sharpen lightly with masking after. Judge at 100 % and at fit. [S20, S21]
- Stars, hair, window frames and signs are detail, not noise. Motion blur and missed focus cannot be fixed.
- Mixed light: white balance on the subject's light; tame a second cast with a mixer saturation cut on that color. [S19]

## Snow, white clothes, high-key

- White should be bright and still hold texture. Auto tends to make snow grey: try `--manual --develop light.whites=10`.
- Snow shadows may be blue; do not bleach everything neutral. [A2]

## Products, food, flowers

- True color, material, outline and labels come first; no `--soften`. Keep labels and text unless the user asks. [S18]
- `--look clean`; white balance from a grey card or a white plate (`--wb-pick`).
- Dust, crumbs and specks: `--heal`. A pure white backdrop: `--subject any --background plain --color #FFFFFF` (look
  at the cut-out: glass, jewelry and liquids are partly transparent and do not cut out cleanly). [S34]
- Food: keep wet highlights, no orange meat or neon greens. Flowers: check red channel clipping instead of adding saturation.
- Crop for a listing: `--crop 1:1` or `--crop 4:5`.

## Indoors, architecture

- Keep the relation between window light and lamps; a white wall need not turn blue.
- Lines and perspective: retouch does not straighten (it would change the framing check). Say so if asked; do not warp
  rooms or furniture.

## Pets, fur, feathers

- No skin softening. Keep eyes, nose, whiskers, fur direction and markings; black fur not grey, white fur not clipped.
- New background: `--subject any`; check ears, tail and whiskers in the cut-out preview.

## Black and white, film, explicit styles

- Only on request or when the user agreed to a style. `--look mono` builds black and white from the photo's own colors;
  judge the tonal separation, not just the lack of color.
- `--look film`: matte blacks, cool shadows and warm highlights, less saturation, fine grain. Intended grain is not noise.
- A style never hides an exposure or retouching flaw.

## New backgrounds and edge rework

Read [background-compositing.md](background-compositing.md).
