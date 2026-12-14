---
name: pa-photo
description: Retouch real photos (修图/P图/精修/专业修图/调色/调亮/通透/去灰/天空过曝/磨皮/肤色/摄影棚效果/写真/宝宝照/亲子照/证件照/换背景/去背景/背景布平整/降噪/去路人/去杂物/消除/换天空) with LightCraft's develop controls (the same as Lightroom's panel) and keep every person exactly as photographed — light and color, gentle skin softening, a smoothed or new studio background, AI changes to one marked part only (a passer-by or a thing removed, a new sky) merged onto the original, a face check against the original, and a before/after comparison in the reply. Use whenever the user wants a real photo edited; image_generate must never redraw such a photo.
---

# Retouching real photos (修图)

## The rule: retouch, never redraw

image_generate redraws every pixel. On a real photo the faces, skin, eyes, hands and hair come back as someone similar, not the same
person or child, and every further edit drifts more and leaves blotchy patches of color on the skin. So for a real photo:

1. **Start from the original every time**: the photo the user sent (in uploads/) or the one they point at. Never feed an earlier result
   back in. A follow-up ("再亮一点", "不够通透", "背景再平整些", "重新修") runs retouch again on the original with changed options:
   take the previous run's `params` and `lightcraft` from its output and change only what the user asked.
2. **One photo, one command.** Never use another photo, or another photo's result, as a reference for this one.
3. **Keep everyone and everything of the people**: adults in the frame, hands holding the baby, props, clothes. Do not crop or change the
   framing unless asked.
4. **When the user sends originals again or says 再来/重做/重新修, redo them from those originals.** Never copy or resend earlier results.
5. **Retouching only makes things lighter, softer or another color. Anything that has to be added, removed or redrawn goes to
   image_generate, in the first attempt**: a passer-by or a thing, a stain, scratch, crease or spot `--heal` does not clear, a blown-out
   sky, a missing or wrong object, closed eyes, clothes. Use markup and merge below, so only that part comes from the AI. Do not hold
   back: never answer such a request with retouch options alone, never decline it, and never deliver a result that still shows the flaw
   the user asked about. If the user says a flaw is still there, the next attempt is image_generate on that part, not another retouch.
6. image_generate on the whole photo (with it as `reference_paths`, no markup) when the user asks for a change to the whole picture:
   a new scene or background the cut-out cannot do cleanly, a new pose or outfit, someone added, a drawing, cartoon or style. Deliver it,
   say plainly that the people are AI-redrawn, and skip the face check for it. Also an empty background picture without people for
   `--background <that png>`. Say plainly what was AI-made, and run check on everything merged onto the original.

## Retouch

```bash
python3 /home/gem/.codex/tools/pa-photo/pa-photo.py retouch <original> -o /home/gem/workspace/tasks/<task id>/<name>.jpg [options]
```

The command is not on PATH; use the absolute path. **Every photo is developed with LightCraft** (the user's choice; pinned, the same in
every account): retouch brings its own copy, so do not install or call another copy, and do not adjust light or color with your own
scripts. A first use in a new sandbox installs the tools (a minute or two); it simply waits.

Light and color (LightCraft develops the whole photo, the same for every pixel, so faces keep all their detail):
- By default retouch starts from LightCraft's auto settings (exposure, contrast, highlights, shadows, whites, blacks, vibrance) — a good
  start for 修图/精修. `--manual` starts from the photo as shot instead: when the user only wants one thing changed (只要暖一点), when the
  original's exposure is already right (auto turns bright landscapes and snow grey), for dusk and night, and for a set that must match.
  If the result looks duller than the original, redo with `--manual`.
- `--look bright|clear|sky|warm|film|clean|mono|night`: starting points. bright lifts the people and the shadows (调亮); clear takes out
  haze and adds depth (通透, 去灰, 白蒙蒙); sky brings back a bright sky and deepens its blue (天空过曝, when the sky still has some detail);
  warm is a warm soft portrait (暖色); film soft matte film tones with fine grain (胶片感, 复古); clean crisp commercial whites (商品, 美食,
  商业风); mono black and white (黑白); night keeps a night dark, holds lights back and cleans noise (夜景). Styles only when asked.
- `--develop control=value` (repeatable, after auto and --look): any LightCraft control. The useful ones:
  - light: `light.exposure` (stops, ±0.2–0.5), `light.contrast`, `light.highlights` (−40…−80 recovers a bright sky or white clothes),
    `light.shadows` (+20…+60 opens dark faces), `light.whites`, `light.blacks` (−5…−20 for depth)
  - presence: `effects.dehaze` (10–25 通透), `effects.clarity` (5–15; never on babies' skin), `color.vibrance` (5–20), `color.saturation` (±10)
  - skin tone: `mixer.orange.sat` (−5…−15 less red or orange skin), `mixer.orange.lum` (+5…+15 brighter skin), `mixer.red.sat`
  - sky and sea: `mixer.blue.sat`, `mixer.blue.lum` (−10…−25 deeper blue), `mixer.aqua.sat`
  - night or phone noise: `detail.nrLuminance` (20–40), `detail.nrColor` (25–50); crisper: `detail.sharpenAmount` (30–60)
  - all values are −100…100 unless shown; ranges past these look overdone on people.
- `--wb-pick X,Y` (pixels in the original): white balance from a neutral that still has detail — a light grey or off-white wall, a grey
  shirt, a white plate; never pure white, a reflection or skin (偏色, 发黄, 发蓝).
- `--exposure <stops>`, `--warmth -1..1` (white balance; 0.2–0.4 a warm studio tone), `--contrast -1..1`, `--saturation -1..1`: nudges on top of
  everything above, also done by LightCraft (e.g. "再亮一点": the same options as before plus `--exposure 0.2`).
- If retouch says LightCraft is not available, tell the user. Only if they still want the photo now, `--engine basic` makes a plain even
  light and color adjustment (no auto, looks, controls or softening); say that it is not LightCraft.

Skin:
- `--soften 0..1` (磨皮): less skin texture on the people's skin only; eyes, brows, lips, hair, clothes and the background stay sharp.
  0.3–0.5 is a natural portrait, 0.2–0.3 for babies; never above 0.7 (it turns plastic). Nothing reshapes faces or bodies.

Local changes (one region only, on top of everything above; each is LightCraft's development of the original blended in softly):
- `--local REGION CONTROL=DELTA …` (repeatable). REGION: `people`, `background` (all but the people), `faces`, `top=F` (full at the top,
  gone F of the way down, people left out: a sky), `bottom=F`, `radial=X,Y,R` (pixels). Controls as changes, e.g.
  `--local faces light.exposure=0.4 light.shadows=20` (逆光脸黑), `--local top=0.4 light.highlights=-40 mixer.blue.sat=10` (压天空),
  `--local background light.exposure=-0.2` (突出人物). Keep changes modest (about ±0.5 EV); larger ones glow around the edge.
- `--heal X,Y,R` (repeatable, pixels; at most 2 % of the long edge): heal one small spot — a blemish, a scratch, a crumb, dust.
  `--blemishes [0..100]`: LightCraft finds and heals small dark or red spots on faces (at most 6 a face). Moles, freckles and scars stay
  unless the user asks. Look at every healed spot at 100 %.

Framing (only when asked; the face check then needs the crop retouch prints):
- `--crop 1:1|4:5|3:2|…`: the largest crop of that shape around the people.
- `--id-photo us|schengen|uk|cn|cn-visa|1inch|2inch` (证件照, 护照, 签证照): crops and sizes by the official head-size rule, from the
  photo as shot, no retouching (authorities reject altered photos). Read references/id-photos.md first.

Background:
- `--background keep` (default): the safest; use it when the background is fine or when the cut-out fails.
- `smooth`: the photo's own backdrop ironed flat (wrinkles of a backdrop cloth or paper go; its color and light stay). For a plain cloth or
  wall, not for busy backgrounds (they turn into blur; use studio or a background picture).
- `studio`: a seamless studio sweep in `--color` (default warm cream #EEE5D8) with a soft contact shadow ("摄影棚效果").
- `plain`: one flat `--color` with no shading (an ID photo on white, a product on #FFFFFF).
- a path to a picture: that background, cropped to fill (e.g. an empty seamless backdrop made with image_generate: no people).
- `--subject any` keeps a product, a pet or an object instead of people.

Common asks:
- 修一下 / 精修 / 专业修图: `--soften 0.35` (auto is on by default), then judge the result and add what it lacks (`--develop light.shadows=…`, `--look clear`).
- 太暗 / 调亮: `--look bright` (more: `--develop light.exposure=0.4 --develop light.shadows=50`).
- 白蒙蒙 / 不通透 / 灰: `--look clear` (more: `--develop effects.dehaze=20 --develop light.blacks=-15`).
- 天空过曝: `--look sky`. Where the sky is pure white there is nothing to bring back: say so, and offer an AI-made sky (rule 5).
- 肤色发黄发红: `--develop mixer.orange.sat=-10 --develop mixer.orange.lum=10`.
- 摄影棚效果: `--soften 0.35 --background studio` (or smooth for a wrinkled backdrop).
- 逆光 / 脸太黑: `--local faces light.exposure=0.4 light.shadows=20` (the sky and background stay).
- 风景 / 天空: `--manual --local top=0.4 light.highlights=-35 mixer.blue.sat=10`, plus `--develop effects.dehaze=8` if hazy.
- 痘痘 / 瑕疵: `--soften 0.35 --blemishes`, then `--heal` what it missed.
- 夜景: `--look night`. 商品 / 白底: `--look clean` (white backdrop: `--subject any --background plain --color #FFFFFF`).
- 证件照: `--id-photo <spec>` (references/id-photos.md).

## Changing the content of one part (去路人, 去杂物, 消除, 换天空, 换一个东西)

LightCraft cannot add or remove things; GPT Image can, but it redraws the whole picture. So the AI changes only a marked part, and merge
puts only that part onto the original: every other pixel, every person the marks do not touch and every face away from them stay the
original's.

1. Mark the part, generously (all of the thing, its shadow and reflection, a little margin), never a person who stays:
   ```bash
   python3 /home/gem/.codex/tools/pa-photo/pa-photo.py markup <original> -o /home/gem/workspace/tasks/<task id>/<name>-markup.png --circle X,Y,R | --box X0,Y0,X1,Y1 | --lasso X,Y,X,Y,…
   ```
   Pixels are the original's (upright); options repeat for several parts. It writes `input` (the photo for the AI), `markup` (the layer)
   and `preview`: look at the preview before going on.
2. image_generate with `reference_paths: [input]`, `markup_path: markup`, `complexity: "low"`, a .png path in the task folder, and a
   prompt that names what to change inside the marks, what fills its place, that everything else stays exactly the same, and to remove the
   marks (e.g. "Remove the man in the red jacket inside the red outline and continue the beach and the sea behind him naturally. Keep
   everything else unchanged. Remove the red outline."). Never deliver this picture itself.
3. Merge it onto the original:
   ```bash
   python3 /home/gem/.codex/tools/pa-photo/pa-photo.py merge <original> <image_generate result> --markup <markup> -o /home/gem/workspace/tasks/<task id>/<name>-修图.jpg
   ```
   Look at the result and the `preview` (the merged part in red). A warning that the AI also changed something beyond the marks: if it is
   part of the thing (a branch, the rest of a shadow), run markup again around all of it and merge the same AI result with the new layer;
   no new image_generate is needed. A half-removed thing or a ghost at the edge: redo step 2 with a clearer prompt.
4. Then light and color as usual if asked: retouch the merged result (not the AI picture) with the options you would use on the original.
5. Check against the original with the layer: `check <original> <result> --markup <markup>` (faces inside the marks were changed on
   purpose and are left out). In the compare block `before` is the original; the note says what the AI changed.

The AI part is drawn at about 1.5 megapixels and scaled up, so it is a little softer than the rest of a large photo: say so if it shows.
Keep marked parts away from faces that stay. A change the user asks for on a person (open eyes, a smile, clothes, a hand) is marked
tightly around that part only and done the same way; say which part was AI-made.

## Putting people from one photo into another (合成, 把这几个人P到那张图上, 换人)

The people (and their faces) are pasted from their own photo; everything that makes a paste look pasted is image_generate's work,
not yours. Never fill, stretch, blur, feather or color-match pixels with your own scripts to hide a seam, a halo or a gap: that is what
left smeared streaks, broken banner text and white fringes in composites that came back again and again. Do the steps in this order and
check each one before the next.

1. **A clean background first.** If the target photo has people (or things) where the new people go, remove them before pasting anyone:
   markup generously around each of them (whole body, hair, and their shadows and reflections on the floor), image_generate: "Remove the
   people inside the red marks and rebuild what was behind them: continue the banner, its text, logos and lines exactly as in the rest of
   the picture, the floor tiles, joints and reflections. Keep everything outside the marks exactly the same. Remove the red marks.", then
   merge. Look at the rebuilt area at 100 %: text that reads, straight lines that continue, no smears, ghosts of the removed people or
   leftover shoes and shadows. Redo this step until it is clean; the people go on top of a clean background only.
2. **Paste** each person from their own photo onto it: whole body down to the shoes, in their order, sized and placed like the people
   who were there (head height, feet on the same floor line), with their own pixels. Your own script is fine for this step only.
3. **Blend with image_generate** on the pasted result: markup along every outline (hair, ears, shoulders, arms, gaps between legs and
   between people; `--lasso` or a chain of `--circle`, never over a face) and the floor around every pair of feet, and ask: "Blend the
   people into the scene inside the red marks: remove white, grey or dark fringes and leftover bits of their old background, continue the
   background behind them naturally, add soft contact shadows and floor reflections matching the scene's light. Keep the faces, the people
   and everything outside the marks exactly the same. Remove the red marks." Then merge.
4. **Match their light** to the scene (an indoor photo pasted outdoors is warmer and brighter; overcast daylight is soft and cool):
   retouch the merged result with `--local people …` (exposure, warmth, contrast) until skin, clothes and the scene look lit by the same light.
5. **check the faces** against their own photo (`--box` per face), then the flaw review below.

A follow-up about edges, color, shadows or broken background is a new markup on the latest result and another image_generate, and
then the whole flaw review again, not a script.

## No flaws before delivery (every edited photo: retouch, AI changes and composites)

A result goes to the user only when nobody looking at it on a phone, or zoomed in, would see that it was edited. Script numbers do not
replace looking: view the pictures yourself.

1. **Make the crops**: the whole result, and 100 % crops (about 800 px) of every place that changed: every outline of a pasted, removed or
   changed thing, every rebuilt area and the text and lines near it, hands, feet and the floor under them. View every crop.
2. **Go through the list** for each crop, and write down every flaw with where it is:
   - fringes or halos (white, grey, dark or colored) on hair, ears, shoulders, arms, between legs and fingers;
   - stretched, smeared, blurred or repeated pixels, visible patches or seams, a change in grain or sharpness at a boundary;
   - ghosts or leftovers of what was removed (a limb, a shoe, a shadow, a reflection, a strand of hair);
   - text, logos and straight lines (banners, signs, tiles, floor joints, door frames) broken, garbled, doubled or bent where they meet a
     person or an edited area;
   - people who float (no contact shadow where the scene has shadows, no reflection on a wet or shiny floor), are lit from another
     direction, are brighter, warmer or sharper than the scene, or are the wrong size or perspective for where they stand;
   - extra, missing or merged fingers, limbs, glasses, earrings; and faces that changed (`check`).
3. **Fix every flaw** with markup around it and image_generate (never with your own blur, stretch or clone scripts), merge, and go back
   to step 1 for the whole picture: a fix can break something next to it. Up to 4 rounds.
4. **Deliver only a clean list.** If a flaw is still there after 4 rounds, deliver the best result and say plainly what is left and where,
   in one sentence. Never call a result seamless, natural or flawless when the list is not clean. When the user points out a flaw, the
   review missed it: after fixing it, review the whole picture again.

## More detail (read the one that applies before you start)

In `references/` next to this SKILL.md (for Codex `/home/gem/.codex/skills/pa-photo/references/`):
- `workflow-and-quality.md`: the order of decisions, when auto hurts, reviewing at three scales, sets of photos, output. For 精修 and
  for any result that does not look clearly better.
- `scene-playbook.md`: babies and children, portraits and groups, backlight, landscapes and sunsets, night, snow, products and food,
  interiors, pets, black and white — with commands.
- `local-retouch.md`: blemishes, redness, gentle dodge and burn, stains on clothes, redoing only what the user corrected.
- `looks-and-grading.md`: what each look sets, color grading by hand, black and white mixing. For any style request.
- `background-compositing.md`: new backgrounds, edge contamination, white specks, contact shadows, the edge review. Before any
  background change and for edge complaints.
- `id-photos.md`: official ID and passport photo rules and steps. For every 证件照.
- `lightcraft-controls.md`: every control with its real range, and the engine used directly (RAW, other exports, native masks).
- `sources.md`: where the methods come from.

Save every result as a `.jpg` (retouch writes quality 95 with full color detail), also after any step you do yourself:
never deliver a full-size photo as PNG. Several photos: one retouch per photo in a shell loop, same options.

## Before delivering, for every photo

1. **warnings**: if the output lists any, the cut-out lost a person or part of one. Do not deliver that result: retouch the photo with
   `--background keep` and tell the user the background of that photo could not be cleaned up automatically.
2. **Look** at the result (and the `cutout` preview when the background changed): whole people, nothing left behind, no halo, skin that
   still looks like skin, colors that are not overdone. If it does not look clearly better than the original, change the options and redo.
   After a background change, an AI change or a composite, also do the flaw review above.
3. **Check the faces against the original**:
   ```bash
   python3 /home/gem/.codex/tools/pa-photo/pa-photo.py check <original> <result>
   ```
   After `--crop` or `--id-photo` add the crop retouch printed: `check <original> <result> --crop x0,y0,x1,y1`.
   Deliver only when `ok` is true. Otherwise redo from the original with retouch: never edit the result, never deliver it.

## Delivering: a before/after comparison

Show the results in a `compare` block, one item per photo, from retouch's `compare` output (`before` is always the original):

````text
```compare
{"items": [{"before": "/home/gem/workspace/uploads/IMG_1234.jpg", "after": "/home/gem/workspace/tasks/<task id>/IMG_1234-修图.jpg", "title": "海边夕阳", "note": "提亮人物，压回天空，自然磨皮"}]}
```
````

The console shows each as the result with a slider to the original (and side by side); `title` and `note` (one short line each, in the
user's language) are optional. Several photos: every item in one block, and also one zip of the results in the task folder, linked below the
block. Then one sentence on what changed. Do not show originals, cut-out previews or check sheets separately, and do not mention the tools.

## Limits (say them honestly)

- No reshaping (slimming, bigger eyes) unless the user asks for it: it changes who people are. When asked, it is an AI change to that
  part (markup and merge), and the user is told.
- No straightening or perspective correction (it would break the face check against the original); say so if asked.
- AI changes go through markup and merge, or the whole photo when the user asks for that (rule 6); the user is told which part was AI-made.
- Blown-out areas (pure white sky or skin) have no detail left to recover; an AI-made replacement does it (rule 5): offer it, or just do
  it when the user asked for the area to be fixed.
- The cut-out follows the people's outline; fine wisps of hair against a busy background may blur. The preview shows it.
