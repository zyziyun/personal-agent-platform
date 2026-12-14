# New backgrounds and clean edges

Read before changing a background (`--background smooth|studio|plain|<picture>`) and whenever an edge, a white speck or
a floating person needs rework. The people, expressions, hands, clothes, props and framing always come from the original;
light and color from LightCraft; cut-outs and masks may use Pillow/OpenCV. Never redraw people. A halo, seam or edge that
retouch's own options below do not clear is marked (markup, outside faces) and blended by image_generate, then merged, never
patched with your own blur or stretch scripts; then the flaw review in SKILL.md.

## Keep the work in layers

- Keep the background picture, the people mask, edge fixes and shadow as separate files in the task's `.tmp/`. When
  the user points at one thing ("the shadow", "the sleeve", "white dots"), redo that layer only and keep what was approved.
- Every new composite still takes the people's pixels from the original (developed by retouch), never from the last result.
- A new background must match the light direction, color temperature, camera height, scale, depth of field and floor
  perspective. An AI-made empty backdrop (no people) is fine for `--background <picture>`; say it is AI-made. [A6]

## Diagnose before fixing the edge

Three different failures; feathering or blurring more fixes none of them:

1. **Wrong mask shape**: a missing hat brim, a changed sleeve, lost fingers or a cord, a piece of old background still
   attached.
2. **Color contamination**: the outline is right but old background color sits in it (white specks, a bright rim, grain).
3. **No ground contact**: a clean outline, but the person floats, or the floor gets a few separate grey blobs.

Automatic cut-outs can leave light background crumbs without any warning. Look at the `cutout` preview every time.

## Mask and edge color

- Walk the outline against the original: hat brim, glasses and cords, below the ears, neck, collar, both cuffs, trouser
  hems, between fingers, socks. White clothes against a light backdrop need special care at corners and folds; never
  erode the whole outline to make it cleaner.
- Remove isolated pieces of old background first, then attached ones. Never "keep only the largest region": several
  people, separate pieces of clothing and small props would be deleted.
- Attached light fragments: remove them only near the confirmed edge, judged by the original background's color and
  position there; never delete "everything light" (white shirts, glasses frames, embroidery, nails, real highlights).
  Thresholds and coordinates belong to this photo only.
- Contaminated edge color: fix the color, not just the alpha. In a narrow band, extend the color of trusted pixels just
  inside the same object outward, then anti-alias. Hard edges (a brim, a collar) stay hard; hair and thin cords keep a
  soft partial transparency. Decontaminate only where contamination is confirmed. [A5]
- Keep transitions narrow and smooth at full size; a fixed feather in pixels is not right for every resolution.
- Blend in one color space (retouch works in sRGB); premultiplied alpha used as straight alpha makes dark or light rims.
  Glass, hair and reflective objects are not fully opaque.

## Shadows and contact

- A contact shadow belongs under what touches the ground (hands, seat, hem, soles); parts higher up cast softer, lighter
  shadow in the scene's light direction. A few elliptical grey blobs or one band under the lowest point look fake.
- When the original floor is simple and its real shadow separable, keep its contact geometry as a soft darkening layer on
  the new floor; when materials or light differ a lot, rebuild it.
- Check hands, both feet and the hem for contact, and the shadow for continuity: no black edge, no heavy patch, no floating.

## Before delivering

1. Whole photo: light direction, depth, scale, floor perspective, contact.
2. Put the cut-out on a dark and on a contrasting plain color (inspection images only, not delivered) and walk the whole
   outline: dark shows white specks and halos, the other shows holes and dark leftovers.
3. Every outline segment at 100 %; cords, cuffs, fingers at 200–300 % to locate, then judge at 100 % again; isolated and
   attached specks alike, not only the spot the user mentioned.
4. Back on the final background: every fixed segment and the shadow, against the original and the previous version.
5. `check <original> <final>`; deliver only with `ok: true` and your own look passing. The face score says nothing about
   edges or taste.
