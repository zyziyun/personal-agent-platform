---
name: widgets
description: Build and embed widgets — reusable HTML components the main session shows inside your reply (boards, timelines, comparisons, trackers, calculators, live views). Use when content would read better as a visual or interactive component than as text, when the user asks for a component, card or view, or to reuse or improve one of the user's existing widgets.
---

# Widgets

A widget is a small web component the user's main session renders inside a message. Build it once (a folder with `index.html`), publish it, and from then on any reply in this account can show it with fresh data by including a fenced block in the reply:

    ```widget
    {"component": "flight-board", "title": "Flights this week", "data": {"flights": [{"no": "UA 857", "from": "SFO", "to": "PVG", "dep": "2026-11-02T11:05", "status": "On time"}]}}
    ```

The block is the whole embed: the data the widget needs goes in `data` (keep it under about 50 KB). Write the reply so it still makes sense if the widget fails to load (a sentence of summary next to it). Prefer the built-in blocks when they fit (chart, map, products, mermaid, choices); build a widget when they do not, or when the same kind of content will come back.

Widgets belong to this account only. The prompt lists the existing ones: reuse or improve one before making another. Changing a widget changes every earlier message that uses it, so keep its data shape backward compatible (add optional fields; never rename or remove one).

## Build

`CLI="python3 /home/gem/.codex/tools/pa-widget/pa-widget.py"`

1. Folder `/home/gem/workspace/widgets/<name>/` (name: lowercase letters, digits, hyphens), or `$CLI pull <name>` to change an existing one.
2. `index.html`: self-contained is best (inline CSS and JS); libraries from a CDN (jsDelivr, cdnjs, unpkg) and other files in the folder also work.
3. `widget.json`: `{"title": "...", "description": "what it shows and the exact shape of data, every field", "example": {realistic data}}`. The description is what later tasks read to reuse it.
4. `$CLI preview <dir>` (390 px wide; also `--width 720` and `--dark`) renders it with the example data to a PNG: look at the PNG and fix what is wrong before publishing.
5. `$CLI publish <dir>` (the same name replaces it), then embed it. Also `$CLI list`, `$CLI delete <name>`.

## The runtime: window.pa

The page has `window.pa` before its own scripts run:

- `pa.onData(data => render(data))`: called with the block's `data` (in a preview, the example). `pa.title`, `pa.user` ({username, name}), `pa.locale` (e.g. "zh", "en"; write labels in that language).
- Theme: style with the CSS variables `--pa-bg --pa-surface --pa-text --pa-muted --pa-border --pa-accent --pa-attention --pa-success --pa-danger --pa-font --pa-radius` (light and dark follow the console). The body is transparent, the message card is the background; use `--pa-surface` for inner panels. `pa.onTheme(theme => ...)` for canvas or chart colors.
- Size: the frame follows the page's height by itself; never use `100vh` or heights over about 900 px. The width is the message width (360 to 760 px): design phone-first, no horizontal scrolling.
- `await pa.ai.ask(input or messages, {system, json: true, effort: "low"})` gives `{text, json}`: an answer from the user's own AI (no tools, no memory; about 20 a minute).
- `await pa.ai.decide({question, options: {id: "what choosing it means"}, context, rules})` gives `{choice, confident, confidence, probabilities}`: an independent judgment model (Jev) picks one of 2-20 known candidates (about 30 a minute; errors `INVALID_INPUT`, `AI_UNAVAILABLE`, `DECIDE_FAILED`, `DECIDE_TIMEOUT`).
- `await pa.fetch(url, {method, headers, body})` gives `{status, url, contentType, text or base64, truncated}`: a web request made from this sandbox (public addresses only, at most 2 MB, no browser cookies; about 60 a minute). For live data such as prices, status pages and APIs. A plain `fetch()` from the page also works for APIs that allow any origin.
- `pa.send(text)`: puts text in the user's input box for them to send to the main session (the user confirms it). For buttons like "Book this one" or "Explain this row".
- `pa.open(url)`: opens a link in a new tab.
- Errors from ai and fetch carry `err.code` (RATE_LIMITED, BLOCKED, FETCH_FAILED, AI_BUSY, PREVIEW in a preview, ...): show a short message in the widget, never a blank one.

## Rules

- Never put secrets, tokens or passwords in a widget or its data; the data is stored in the message.
- Handle missing or extra fields and empty lists gracefully (old messages keep their old data).
- Keep it light: render something at once; no large libraries for a small view.
