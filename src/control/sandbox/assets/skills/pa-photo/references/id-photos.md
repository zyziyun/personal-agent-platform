# ID and passport photos (证件照)

Read whenever the user wants a passport, visa, ID or 证件照 photo. The rules come from the authorities' own pages
([sources.md](sources.md), read 2026-10-31); rules change, so tell the user to confirm with the office they apply to.

## What every authority says

Almost all of them want the photo **unaltered**: no retouching, filters, composites or AI. So for an ID photo retouch:
- only frames and sizes the photo by the head-size rule, starting from the photo as shot (no auto, no looks, no
  softening, no heal, no local changes: `--id-photo` refuses them);
- may correct light and white balance if the original is too dark or tinted (`--exposure`, `--wb-pick`; China's visa page
  asks for a natural tone, neither over nor under exposed);
- replaces the background (`--background plain --color #FFFFFF`) only when the user accepts that this makes a composite,
  which China ("no alterations, no composite photos"), Schengen consulates and the UK ("unaltered by computer software")
  may reject. Best is a photo taken against a plain light wall, with `--background keep`.

Canada forbids any edit, cropping included: do not make Canadian passport photos; tell the user to use the original as
taken by the photographer.

## Specs (`--id-photo SPEC`)

| SPEC | Print | Head (chin to top of hair) | Other rules | Output |
|---|---|---|---|---|
| `us` | 2 × 2 in (51 × 51 mm) | 1–1 3/8 in (25–35 mm), 50–69 % of the height | plain white or off-white background, no glasses, taken in the last 6 months [S24] | 1200 × 1200 px |
| `schengen` | 35 × 45 mm | 32–36 mm (face 70–80 % of the photo) | white or off-white; glasses only if frames do not cover the eyes; not older than 3–6 months [S27, S28] | 827 × 1063 px |
| `uk` | 35 × 45 mm (not trimmed from a larger photo) | 29–34 mm | plain cream or light grey, no shadows; digital at least 600 × 750 px, taken in the last month [S25, S26] | 827 × 1063 px |
| `cn` | 33 × 48 mm (passport, travel document) | 28–33 mm, head width 15–22 mm; 3–5 mm above the head, at least 7 mm below the chin | white background, color, untinted glasses only [S29] | 390 × 567 px |
| `cn-visa` | 33 × 48 mm | as `cn` | online upload JPEG at most 354 × 472, 40–120 KB; white or near-white, ears visible [S30, S31, S32] | 354 × 472 px |
| `1inch` / `2inch` | 25 × 35 / 35 × 49 mm | 60–70 % (convention, no official rule) | common Chinese 一寸/二寸 print sizes | 295 × 413 / 413 × 579 px |

Japan's passport photo (35 × 45 mm, head 34 ± 2 mm) could not be checked on MOFA's page; use `schengen` framing only if
the user confirms. US eye-height and digital-size rules could not be checked either.

## Steps

1. The original must show one person facing the camera, the whole head with room above and the shoulders below; a
   turned head, sunglasses or a hat are refused by the rules, not fixed by editing. Say so before cropping.
2. `retouch <original> -o <task>/<name>-id.jpg --id-photo us` (add `--exposure`/`--wb-pick` only if needed, and the plain
   background only if the user agreed to a composite).
3. Read `idPhoto.headShare` against `allowedHeadShare` and look at the result: the top of the hair as the cut-out found
   it, the chin, the eyes level and open, no shadows on the face. Big hair or a hat brim can mislead the head measure.
4. Check with the crop retouch printed: `check <original> <result> --crop x0,y0,x1,y1`.
5. Deliver the JPEG at the spec's pixels (with the right DPI for printing at the stated size); for a print sheet, tile
   copies on a 4 × 6 in page only if asked.
