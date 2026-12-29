---
name: md2pdf
description: Render a Markdown file to a PDF with md2pdf (pandoc + WeasyPrint). Use when the user asks for a PDF, wants a document to read or share outside the terminal (reports, review summaries, meeting notes, README exports, generated docs), needs Markdown rendered with tables, alerts, code highlighting, Mermaid diagrams or a TOC, or asks to "make this a document" instead of a chat message.
---

# md2pdf

`md2pdf` lives in `agent/bin` (on `PATH` in every bash call) and turns one Markdown file into one PDF. Dependencies are already installed: pandoc, WeasyPrint, `mmdc` for Mermaid.

## When to use it

- the user asks for a PDF, or for a document they can send, print or read on a phone;
- a deliverable is Markdown that should look like a document — a report, review summary, runbook, design note, README export;
- the content has structure that a terminal loses: tables, GitHub alerts (`> [!NOTE]`), long code blocks, Mermaid diagrams;
- the user says "make this into a document" rather than "paste it here".

Do not use it for a quick answer in chat, and do not paste a large Markdown document into chat as a substitute — write the `.md` file, render it, and report the path.

## Usage

```
md2pdf report.md                 # -> report.pdf next to the source
md2pdf report.md out.pdf         # explicit destination
md2pdf --landscape --toc *.md    # glob: one PDF per file
cat x.md | md2pdf -              # stdin -> x.pdf
```

Worth knowing:

| option | effect |
|---|---|
| `-t, --toc` | table of contents page with page numbers |
| `-n, --numbered` | number the section headings |
| `-l, --landscape` | landscape pages (wide tables) |
| `--paper NAME` | `a4` (default), `letter`, `legal`, `a3` |
| `--title TEXT` | override the document title |
| `--mermaid` / `--no-mermaid` | force or disable Mermaid rendering (default: auto when `mmdc` exists) |
| `--css FILE` | append extra CSS after the built-in GitHub-like stylesheet |
| `--keep-html` | keep the intermediate HTML for debugging |
| `--open` | open the PDF when done |

Exit codes: `0` ok, `1` usage/runtime error, `2` missing dependency — so `md2pdf x.md && echo rendered` works as a shell conditional.

## Working habits

- Write the source `.md` first (or use the one you already produced), then render; keep the `.md` next to the PDF so the user can edit and re-render.
- Relative images and links resolve against the Markdown file, so render from a tree where those paths are valid, or fix them before rendering.
- Wide tables are shrunk to fit and very wide ones fall back to landscape; if a table is still unreadable, `--landscape` is the next step, not a CSS rewrite.
- Mermaid fences are rendered through `mmdc` (or `npx`) and can take a few seconds per diagram — for a document with several diagrams this is a long job: start it with `pi-run`/`pi-wait` (see the [long-jobs](../long-jobs/SKILL.md) skill) instead of blocking.
- Report the absolute path of what you produced. If the user wants it delivered, attach or send the PDF rather than describing it.
