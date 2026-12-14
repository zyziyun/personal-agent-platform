# Local retouching: skin, spots, dodge and burn, stains

Read when automatic softening leaves visible blemishes or redness, when light should follow the face, or when the user
asks to clean a stain off clothes. Light and color always come from LightCraft's development of the original; local
work only decides where.

## Decide what the problem is

Look at the face at 100 % first. Blemishes, redness and rough texture are different problems with different tools; pores
on the nose, stubble, moles and freckles are not blemishes. Removing too much detail looks unnatural; keep what makes the
person who they are. [S11, S12]

| Problem | Tool |
|---|---|
| Rough texture overall | `--soften 0.3–0.5` (adults), 0.1–0.25 (babies); never above 0.7 |
| A few spots (spots, scratches, crumbs) | `--blemishes` (LightCraft finds small dark or red round spots on faces and heals them) or `--heal X,Y,R` for each spot you saw |
| Redness on cheeks or nose | `--develop mixer.red.sat=-8…-15` with `mixer.red.lum=+5`; it moves every red, so check lips and clothes |
| Uneven light on the face | dodge and burn with `--local` (below) |

`--soften 0.6` does not fix spots or redness; it is a different problem, not a stronger setting.

## Heal spots

- `--blemishes [0..100]` (50 by default): at most 6 spots per face; faces smaller than about 160 px wide and faces with
  many candidates (stubble, freckles) get none. The output lists the spots under `lightcraft.blemishes`; look at them.
- `--heal X,Y,R` (repeatable, pixels in the original; R at most 2 % of the long edge): find the spot by cropping the
  original with Python at 100 %, then give its centre and a radius just covering it. LightCraft heals from the best
  matching skin nearby.
- Never heal moles that identify someone, freckles, scars the user did not ask about, or features (eyes, lips, brows).
- Check every healed spot at 100 %: texture continues, no smudge, no repeated pattern. Then run `check`.

## Dodge and burn, gently

Follow the light the photo already has: brighten what is already lit (forehead, nose bridge, cheekbone), darken what is
already shadowed (under the jaw, beside the nose). A highlight on the wrong side looks wrong even when nobody can say why.
Dodge more than burn; heavy burning looks muddy. Build up small changes; the result should be hard to spot next to the
original. [S9, S10]

- A face too dark against its surroundings: `--local faces light.exposure=0.2–0.5 light.shadows=10–25`.
- A spot of light on the subject (a vignette in reverse): `--local radial=X,Y,R light.exposure=0.2` (full inside R/2,
  fading to nothing at 1.5 R, pixels in the original).
- Subject separation: `--local background light.exposure=-0.2` (people kept).
- No reshaping: nothing makes a face slimmer, a nose smaller or eyes bigger.

## Stains on clothes or hats

- First `--heal` small marks (it keeps the fabric's texture, folds, seams, printed or embroidered text).
- A larger stain heal cannot fix: remove it with image_generate in the same attempt, for **that object alone**
  (markup around the stain, image_generate, merge; SKILL.md "Changing the content of one part"), so only the stain's
  area is AI-made. Never on faces, skin, hair or hands; text and embroidery must match the
  original; tell the user which part is AI-made. Then run `check` on the final photo.

## After the user corrects you

"The hat is fine, the skin is not": keep what was approved and redo only the skin. Every new development still starts
from the original; never feed the previous result back in. Compare original, new version and the previous one at 100 %
where it changed.
