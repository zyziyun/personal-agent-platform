---
name: pa-documents
description: Create, modify and convert Word/Excel/PowerPoint/PDF documents inside the sandbox with python-docx, openpyxl, python-pptx and headless LibreOffice. Use for generating reports, spreadsheets with formulas, slide decks, or converting between Office/PDF formats.
---

# Sandbox document tools

Create, modify and convert documents inside the sandbox. All processing happens in the sandbox; it does not rely on Office on the host.

## First check that the tools are ready

```bash
/home/gem/.codex/tools/pa-doc/bin/pa-doc doctor        # prints the readiness of the CLI and the Python libraries in one go
```

These tools come with every sandbox and are installed automatically after the sandbox starts; the user does not need to do anything. If they are not ready, installation is still running (about a minute or two the first time in a new environment):
wait a little and run `doctor` again; if they are still not ready, tell the user truthfully that the document tools are temporarily unavailable, and do not pretend it worked.

## Preferred entry point: `pa-doc`

The command is installed at `/home/gem/.codex/tools/pa-doc/bin/pa-doc` (it is not on PATH; call it by absolute path):

```bash
/home/gem/.codex/tools/pa-doc/bin/pa-doc --help
```

Common commands:

- Word: `pa-doc docx-new <path> --text "..."`, `docx-read`, `docx-append`
- Excel: `pa-doc xlsx-new <path> --rows "a,b"`, `xlsx-set <path> B4 --value "=SUM(B1:B3)"`, `xlsx-read --values`
- PPT: `pa-doc pptx-new <path> --titles "Page 1"`, `pptx-read`
- Conversion: `pa-doc convert <path> --to pdf` (docx/xlsx/pptx/csv/txt are also supported)
- PDF text: `pa-doc pdf-text <path>`

Always use absolute paths inside the workspace (`/home/gem/workspace/...`). The tool only reads and writes files inside the workspace. For brevity the rest of this document writes `pa-doc`; actually use the absolute path above.

## Using the Python libraries directly

When you need finer control, use the libraries directly (they share the same isolated venv as `pa-doc`):

```bash
/home/gem/.codex/tools/pa-doc/venv/bin/python -c 'from docx import Document; d = Document(); d.add_paragraph("Hello"); d.save("/home/gem/workspace/report.docx")'
```

Available: `docx` (python-docx), `openpyxl`, `pptx` (python-pptx), `pypdf`, `reportlab`.
For Chinese text, specify a font (such as `宋体` / `Noto Sans CJK SC`) and check that it renders correctly.

## Hard rules for Excel formulas

**openpyxl does not calculate formulas.** Writing `=SUM(A1:A5)` only stores the formula string, with no cached value;
a reader that does not recalculate will see a blank. Therefore:

1. Write the formula with `xlsx-set` or openpyxl;
2. Run `pa-doc xlsx-recalc <path>` so LibreOffice recalculates and writes the cached values. By default the output goes to a new file
   `<original name>.recalc.xlsx` and **does not overwrite the original**; it overwrites the original only with an explicit `--in-place`,
   and `--out <path>` sets the output path;
3. Run `pa-doc xlsx-read <path> --values` to confirm the cached values really appear.

It only counts as success when step 3 shows real numbers; do not report the calculation as done just because the formula was written.

## LibreOffice conversion

```bash
soffice --headless --norestore --nolockcheck --nodefault --nologo   -env:UserInstallation=file:///tmp/lo-profile-$$   --convert-to pdf --outdir /home/gem/workspace/out /home/gem/workspace/input.docx
```

- Use a separate `-env:UserInstallation` each time so conversions do not interfere with each other.
- Do not add a `--` separator: LibreOffice 7.3 fails outright with `Error in option: --`. The paths are absolute,
  so they will not be mistaken for options.
- Write output to a new file inside the workspace; **do not overwrite the user's original**.
- Fonts and complex layouts may differ from Office on the user's own computer; do not promise 100% fidelity, and actually check the result after converting.
- Legacy formats (.doc/.xls/.ppt) can be converted to modern formats first and then processed.

## Delivery

Put generated files in a project directory under `/home/gem/workspace` or in `.scratch/artifacts/<topic>/`;
do not scatter them in the workspace root. The final reply delivers the document link, the key content and necessary limitations; keep commands and checking steps in the process notes,
and do not list the skills, tools or commands used in the final reply or in the delivered document unless the user explicitly asks.
