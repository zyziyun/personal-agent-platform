# Workflow and quality review

Read for any 精修/专业修图, a set of photos, or when a first result does not look clearly better. Source numbers refer to
[sources.md](sources.md).

## Order of decisions

This is the order to decide in, not LightCraft's internal pipeline. Change one problem at a time and stop when it looks right.

1. **Read the original**: orientation, size, what the phone already did (HDR, sharpening, smoothing), which highlights and
   shadows still hold detail. The histogram is a hint, not a score: snow, silhouettes, stage lights and speculars are
   allowed to clip. [A1]
2. **Purpose**: a record (ID photo, product color, a keepsake) stays true; a portrait or landscape may take a style.
   Unstated: natural look, original framing, nothing added or removed.
3. **White balance** before anything else, on the main light. Pick a neutral that still has detail (a light grey or
   off-white wall, a grey shirt) with `--wb-pick X,Y`; never pure white, a reflection, a colored bounce or skin. Under
   mixed light keep the background's own warmth or coolness. Neutral is not always best for portraits: a little warmth
   (`--warmth 0.1–0.3`) is a choice. [A2, A8, S35]
4. **Exposure from the subject's mid-tones**, then highlights, shadows, whites, blacks. Do not crush everything grey and
   then pull shadows hard: that brings out noise and halos. [A1, A9]
5. **Local light** only when the global result is right for one part and wrong for another (a dark face against snow, a
   bright sky over a good foreground): `--local`. [A3, S16]
6. **Color**: HSL changes hit everything of that color (orange is also wood and sunsets, red is also lips and clothes,
   blue is also denim and shadows). Look at what else shares the color before moving a mixer slider. [S1, S7]
7. **Detail**: noise reduction before sharpening; sharpen real edges only (`detail.sharpenMasking`). [S20, S21]
8. **Style last** (`--look`, color grading), and only as far as the subject and the time of day allow.

## LightCraft auto: when to turn it off

retouch starts from LightCraft's auto settings. Auto aims for a "correct" mid exposure, so it:
- darkens bright scenes (snow, beaches, a well-exposed landscape) and can make them grey and dull;
- brightens dusk, night, stage and candle light toward daytime.

Use `--manual` (start from the photo as shot) when the original's exposure is already right, for night and dusk, and for
a set that must match. Compare the result with the original every time; if auto made it worse, redo with `--manual`.

## Review at three scales

1. **Phone size**: subject, mood, colors, distractions. Does it look clearly better than the original?
2. **100 %** (crop with Python to look): eyes, skin texture, hair, fabric, noise, banding, heal seams, cut-out edges.
   200–300 % only to find a defect; judge it again at 100 %.
3. **The specific risk**: faces and hands for people, lines for buildings, color and labels for products, edges on dark
   and light grounds for a new background, consistency for a set.

Claim only what you looked at. `check` measures face detail, not taste, edges or identity; a photo where no face was
found is not thereby fine.

## A set of photos

- Same light, same scene: one set of options for all of them (a shell loop), then look at each.
- Exposure or light differs (indoor vs outdoor, front-lit vs backlit): group them and give each group its own options;
  `--manual` plus the same `--develop` values keeps colors consistent, auto adapts exposure per photo.
- Never copy local masks or heal spots from one photo to another: subjects move. [S36]
- Never use one photo (or its result) as pixels for another.

## Output

- Full-size JPEG (retouch writes quality 95, full color detail, sRGB with LightCraft's profile). PNG only for a
  transparent or lossless request, never a full-size delivery.
- Changing the DPI number adds no detail; upscaling is not retouching.
- Prints: screen and paper match only on calibrated equipment; do not promise it.
- Open the saved file again before delivering: orientation, size, edges, sky gradients, JPEG blocks, skin.

## Situations to test your decision against

| Input or feedback | Right decision |
|---|---|
| Baby in natural light | no adult skin softening, whitening or clarity; keep the fine hair |
| Dusk landscape | `--manual`; do not turn it into daytime; no skin softening |
| Dark people, good sky | `--local people` or `faces`, not more global exposure |
| Highlights lost in a JPEG, RAW available | try the RAW (see [lightcraft-controls.md](lightcraft-controls.md)) before saying it is gone |
| Window light plus tungsten | white balance on the main light, keep the other warm; do not strip all orange |
| Neon night | `--look night`, check single-channel clipping, keep the dark |
| White clothes on white, new background | check the clothing edge, never erode the whole outline |
| "Only the shadows" | keep everything else; change only that option |
| Glass bottle, jewelry | keep text, reflections, transparency; no opaque cut-out |
| Indoor and outdoor shots in one set | group them, options per group |
