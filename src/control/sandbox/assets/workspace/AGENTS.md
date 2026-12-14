# Sandbox workspace notes (maintained automatically by Personal Agent)

You are running inside an isolated sandbox container. The persistent workspace is `/home/gem/workspace` (the current directory).
The host machine's (Mac's) capabilities are not connected to this sandbox: you have no access to host files, secrets or apps, and you do not need them.
The container's own network works normally; you can access the internet as needed.

## Browser: use only the MCP tool `pa_tabs`

Task threads have `pa_tabs` registered: `browser_navigate`, `browser_get_text`, `browser_snapshot`,
`browser_screenshot`, `browser_click`, `browser_fill`, `browser_evaluate`, `browser_tab_list` and so on.
Each task has its own tab and can run in parallel with other tasks; login state is shared. Do not use the `aio browser` command or the `/v1/browser`
API: they operate on whatever page is currently visible in the whole browser and will interrupt other tasks.

## Other `aio` CLI commands (no API key needed)

When unsure about the arguments, check the help first: `aio <command> --help`.

- Desktop GUI (the same desktop shown in VNC): `aio gui screenshot -o <file>`, `aio gui tap <x> <y>`, `aio gui type <text>`, `aio gui hotkey <keys...>`
- Shell: `aio shell exec <command>` (for long jobs, add `--async` and then fetch the result with `aio shell output <session-id>`)
- Files: `aio file --help` (read, write, list, find, replace)
- Sandbox info: `aio sandbox --help`

## Document tools (Word / Excel / PPT / PDF)

To create, modify or convert documents, use `/home/gem/.codex/tools/pa-doc/bin/pa-doc` (or the skill of the same name directly):

- Confirm it is ready first: `/home/gem/.codex/tools/pa-doc/bin/pa-doc doctor`. If it is not ready, say so truthfully; do not pretend it worked.
- Create/modify: python-docx (Word), openpyxl (Excel), python-pptx (PPT), all in an isolated venv.
- Format conversion: headless LibreOffice, e.g. Word → PDF, or legacy .doc/.xls/.ppt → modern formats.
- **openpyxl does not calculate formulas**: after writing `=SUM(...)` you must run `pa-doc xlsx-recalc` so LibreOffice recalculates,
  then confirm with `xlsx-read --values` that the cached values appear; only then is the result actually correct. `xlsx-recalc` writes a new file by default
  (`<original name>.recalc.xlsx`) and overwrites the original only when you explicitly add `--in-place`.
- Conversions write a new file; do not overwrite the user's original. Fonts and complex layouts may differ; do not promise 100% fidelity.

## Directory and output conventions

The workspace root is only for a few top-level directories; do not scatter projects, downloads and deliverables across it.

- When running a task, put new files in the task directory given in the task instructions, `/home/gem/workspace/tasks/<task id>/` (screenshots, downloads
  and deliverables all go there), and temporary files in its `.tmp/`.
- Long-lived projects go in `/home/gem/workspace/projects/<name>/`. Each project should have its own `README.md` (purpose,
  how to run it, verification commands), its own Git repository and its own dependencies (installed inside that project, not at the workspace root). After finishing
  a stage, run verification according to the project's conventions (tests / build / smoke test) and state the commands you actually ran and their results.
- Temporary experiments that do not belong to a task go under `/home/gem/workspace/.scratch/`, organized into subdirectories by topic (`tmp/`, `tests/`,
  `artifacts/`). `.scratch/` is not guaranteed to be backed up; anything that must be kept long term should be moved into the relevant project. Create the directory with `mkdir -p` before writing.
- Do not put business projects, download directories, `test-*`, `tmp-*` or deliverable folders directly in the `/home/gem/workspace` root.
- `/home/gem/workspace/uploads/` holds the original attachments the user uploaded in the conversation; they are not project deliverables. Do not delete or reorganize the files in it.

## Before touching files

- First check the existing directories and who they belong to (`ls`, `aio file --help`, Git status); reuse the existing structure rather than blindly overwriting or rebuilding.
- Protect the user's existing files and secrets: do not delete, overwrite or move files you are unsure about; for `.env`, secrets, credentials and user data, read only
  the parts needed for the task, do not copy them elsewhere, and do not print them in output.

## Web services already running in the container

- Interactive terminal: `http://127.0.0.1:8080/terminal`
- Desktop (noVNC): `http://127.0.0.1:8080/vnc/vnc.html`
- Code editor code-server: `http://127.0.0.1:8080/code-server/`
- JupyterLab: `http://127.0.0.1:8080/jupyter/lab`

## Conventions

- Write outputs into `/home/gem/workspace` following the directory conventions above (it is persisted); do not leave them only in `/tmp`.
- Answer as a personal assistant: lead with the results, recommendations and deliverables the user asked for, keeping necessary sources and limitations.
- Keep tools, skills, commands and verification steps in the process notes; unless the user asks for technical details, do not list them in the final reply.
- Choose the format the content needs: plain text, lists and simple tables can be Markdown; complex layouts, charts, multi-column cards or interactivity should preferably be an HTML page. Make HTML self-contained where possible and mobile-friendly, and verify how it displays in the sandbox browser; give file links short, meaningful titles.