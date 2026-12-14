---
name: pa-graphic
description: Make images whose content is mainly text or layout (tables, schedules, meal or study plans, checklists, timetables, menus, certificates) by writing an HTML page and rendering it to a PNG. Not for illustrated graphics (recipe cards, posters, picture guides, illustrated infographics): image_generate draws those whole. Use whenever such an image is created or changed, including a one-word edit.
---

# Text and layout images: HTML, rendered to PNG

## Rules

- An image whose value is its text or layout is built as an HTML page and rendered with `pa-render`.
  **Never draw it with image_generate, and never use image_generate to change its text**: the image model redraws every pixel,
  so each edit blurs the picture and garbles characters, and the damage piles up edit after edit.
- image_generate is only for the drawn parts (illustrations, icons, photos, stickers). Generate each one once as its own PNG
  (transparent background when it sits on a colored card) in the page's `assets/` folder and place it with `<img>`.
  Reuse those files when the page changes; generate an asset again only when the drawing itself has to change.
  Simple icons (foods, objects, weather) can be emoji instead: Noto Color Emoji is installed and renders crisply.
- Never paint text onto a PNG with Pillow or similar. Change the HTML and render again.

## Which images belong here

- **A working sheet** (timetable, checklist, plan, table, menu, certificate): its value is exact text in a clear grid, and it gets
  edited again and again. Build it here as HTML: clean type, a few emoji or icons.
- **An illustrated graphic** (recipe card, poster, picture guide, product or travel sheet, invitation, an infographic with photos or
  drawings, anything the user will show to other people, and anything asked for as "like this picture"): do not build it as HTML.
  image_generate draws the whole image in one call, as its own instructions describe. A colored header with paragraphs and a
  numbered list is never an answer to such a request.

## Files

- Keep the page next to its image: `/home/gem/workspace/tasks/<task id>/<name>.html`, its `assets/`, and the rendered `<name>.png`.
- To change an image made earlier, look for its `.html` in the folder of that PNG. Copy the page and its `assets/` into this task's folder, edit, and render a new PNG.
- If an earlier working sheet has no HTML (it was drawn with image_generate), rebuild it once as HTML: read every line of text from the image carefully
  (zoom in on small text), keep the same structure and colors, and generate fresh illustration assets. Do not embed the old flattened image or crop pieces out of it.

## Building the page

- Fixed width: `<body style="margin:0; width:1080px">` and render at the default `--width 1080`. The height follows the content.
- Readable on a phone: body text at least 26px at this width, titles larger; leave padding at the edges.
- Fonts are installed locally: `font-family: "Noto Sans CJK SC", "Noto Sans", sans-serif` (use "Noto Sans CJK TC" for Traditional Chinese). Do not load web fonts.
- One self-contained file: CSS in a `<style>` block, images by relative path. Scripts and network resources are not needed.

## Rendering

The command is not on PATH; use the absolute path:

```bash
python3 /home/gem/.codex/tools/pa-graphic/pa-render.py /home/gem/workspace/tasks/<task id>/<name>.html /home/gem/workspace/tasks/<task id>/<name>.png
```

- Renders the whole page at 2x (a 2160 px wide PNG) and prints JSON with `png`, `width` and `height`; on failure it prints `error`, which you report truthfully.
- Options: `--width` (CSS px, default 1080), `--height` (fixed height instead of the full page), `--scale` (default 2).

## Checking and delivery

Look at the PNG once (view_image) before delivering, and fix the HTML if anything overflows, wraps badly or is cut off.
Show it in your reply with ![description](path to the png). The HTML stays in the folder for the next change; do not mention it unless the user asks.
