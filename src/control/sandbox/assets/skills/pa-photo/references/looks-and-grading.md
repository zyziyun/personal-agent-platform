# Looks and color grading

Read when the user asks for a style (暖色, 胶片感, 日系, 清新, 高级感, 黑白, 夜景, 商业风) or a look needs tuning. A style comes
after the photo is corrected (white balance, exposure); grading cannot fix a wrong white balance and cannot take
saturation away. [S2]

## The built-in looks (`--look`)

| Look | What it sets (LightCraft controls) | For |
|---|---|---|
| bright | exposure +0.2, shadows +30, highlights −25, vibrance +10 | dark people, 调亮 |
| clear | dehaze +12, clarity +8, blacks −8, vibrance +12 | haze, 通透, 去灰 |
| sky | highlights −70, whites −15, blue sat +15 / lum −15, dehaze +8 | a bright sky that still has detail |
| warm | white balance +350 K, vibrance +8, orange sat −6 / lum +6, gold highlights (hue 40, sat 10), clarity −5 | warm, soft portraits, 暖色 |
| film | matte curve (blacks lifted to 5 %, whites eased to 96 %), cool shadows (hue 200, sat 12), warm highlights (hue 42, sat 10), saturation −10, fine grain 12 | 胶片感, 复古 |
| clean | whites +12, blacks −6, vibrance +6, clarity +6, dehaze +3, sharpening 35 with masking 40 | products, food, catalog portraits, 商业风 |
| mono | black and white mixed from the photo's own colors, contrast +12, clarity +6 | 黑白 |
| night | starts from the photo as shot; highlights −45, shadows +20, blacks −8, noise reduction (luminance 25, color 40), light sharpening | night, low light |

Any `--develop` value replaces the look's value for that control; `--warmth` and the other nudges add on top. Judge the
result: a look is a starting point, and one strength does not fit every photo.

## Grading by hand (`grading.*`)

- Hue wheels: shadows, midtones, highlights, global; `sat` 5–15 is already visible, 20+ is strong. [S2]
- Choose hues already in the photo, or complementary pairs (cool shadows ~200–220 with warm highlights ~35–50). [S2]
- `grading.blending` (50): lower keeps shadow and highlight colors apart, higher mixes them. `grading.balance`: negative
  counts more of the photo as shadow. [S2]
- Warm sunset or portrait: orange (hue ~35–45) in highlights and midtones, a slight highlight luminance lift; leave the
  shadows uncolored, only darker. [S15]
- Film: lift the black point with a curve (the film look's `develop.curve`), lower saturation, complementary tones in
  moderation, grain last and judged at 100 %. [S13, S14]
- Clean commercial: neutral white balance from a grey or white reference, colors checked against the product, no grain,
  no colored grading. [S7, S18]
- Skin must still look like skin after grading: check faces at 100 % and keep `grading.highlights.sat` low on portraits.

## Black and white

`--look mono` uses LightCraft's automatic mix from the photo's colors. To change how a color turns grey, add
`--develop bw.<red|orange|yellow|green|aqua|blue|purple|magenta>=±N` (e.g. `bw.orange=10` brighter skin, `bw.blue=-20`
darker sky; foliage is mostly yellow and green, so darken it with both, e.g. `bw.yellow=-40 bw.green=-40`). Judge tonal separation between subject and background, not just the absence of color.
