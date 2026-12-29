# Pi configs

This repo is a collection of various [Pi](https://github.com/earendil-works/pi) coding agent configs that I personally use.

## Installation

1. Clone this repository
1. Run `bootstrap` script, which creates symlink at `~/.pi` to cloned repository.
1. Open `pi` and it will automatically pick up extensions, skills and settings from the cloned repository

## Contents

Skills and extensions are mostly created and edited by the agent — keep this summary in sync when adding or changing them.

### Extensions (`agent/extensions/`)

- [bash-guard.ts](agent/extensions/bash-guard.ts) — blocks dangerous bash patterns: filesystem-root scans (`find /`, `du -sh /`, `rg foo /`, …) and self-matching `pgrep`/`pkill -f`, whose pattern matches its own command line (silent wait loops that never end); suggests the bracket trick or `kill -0 <pid>`
- [background-compaction/](agent/extensions/background-compaction/) — compacts the session in the background instead of pausing it: fires the summarization LLM call at `compactionThreshold` (settings.json, default 120k; `/compact-threshold` menu, `⏲ used/threshold (pct)` footer gauge — dim/warning/error as it nears 100%, `· ⟳ compacting` while a job runs) while the session keeps running, then splices the result in at the next turn boundary via a compaction entry — messages added meanwhile are preserved; native compaction stays as backstop (ready results are handed over via `session_before_compact`); live spinner + ✓/⚠ result in a widget above the editor; `/bg-compact` force-starts a job, `/bg-compact cancel` aborts one ([index.ts](agent/extensions/background-compaction/index.ts) + pure [threshold.ts](agent/extensions/background-compaction/threshold.ts), unit-tested in [tests/background-compaction.test.ts](agent/tests/background-compaction.test.ts))
- [job-status](agent/extensions/job-status.ts) — live progress of `pi-run` jobs as a widget above the editor plus a footer status, read from each job's `.status` record, so long waits stay visible without printing anything into the conversation
- [pin.ts](agent/extensions/pin.ts) — compaction-proof pinned context: pin text, files, or skills into the system prompt via `/pin`; stored per session in `<session-file>.pin.md`
- [gptplus5-provider.ts](agent/extensions/gptplus5-provider.ts) — custom provider for [GPTPlus5](https://az.gptplus5.com) (new-api gateway): prices from the public `/api/pricing` (ratio math + `tiered_expr` expression parsing), key balance (remaining budget) in the footer, provider-scoped `/gptplus5-models` price picker, GLM reasoning replay, `/gptplus5-refresh`
- [routerai-provider.ts](agent/extensions/routerai-provider.ts) — custom provider for [RouterAI](https://routerai.ru): per-provider billed pricing (cost corrected per request from the routed provider's rates), lazy per-model price refresh, `/routerai-models` price picker, ordered provider preference (`/routerai-providers`, sent as `provider.order`), GLM reasoning replay
- [telegram-notify/](agent/extensions/telegram-notify/) — one-way notifications to the user's personal Telegram bot ([index.ts](agent/extensions/telegram-notify/index.ts) + pure [core.ts](agent/extensions/telegram-notify/core.ts)): `telegram_notify` tool (send/status) with a deterministic signed header (hostname · directory · session name · session id) computed by the extension, never the model; long texts as .txt documents or ≤4096-char paragraph-boundary splits; `/telegram-notify-setup` stores the BotFather token + chat id in gitignored `auth.json` (0600, `!command` keychain keys supported); the tool never reads Telegram and never asks for tokens in chat — core module is pi-free and unit-tested in [tests/telegram-notify.test.ts](agent/tests/telegram-notify.test.ts)
- [turn-timer.ts](agent/extensions/turn-timer.ts) — wall-clock run timer: measures time from prompt start until pi settles, shows live elapsed time, cost, and estimated generation tok/s in the footer, then writes a transcript summary with elapsed time, turn count, cost (total + input/output/cache split, compactions included), and average generation rate over streaming time
- [web-search/](agent/extensions/web-search/) — `web_search` and `web_fetch` tools replacing the old web-search skill, so the model never hand-writes curl to search engines: general search via the keyless Exa MCP endpoint (primary) with DuckDuckGo HTML fallback and one retry per backend; page fetching via w3m with Jina Reader as fallback for JS-heavy/bot-blocked pages; failures reported as provider failures, never as "no results exist" ([index.ts](agent/extensions/web-search/index.ts) + pure [core.ts](agent/extensions/web-search/core.ts), unit-tested in [tests/web-search.test.ts](agent/tests/web-search.test.ts))

### Skills (`agent/skills/`)

- [bootstrap](agent/skills/bootstrap/SKILL.md) — prepare an empty directory for development/investigation: git, AGENTS.md with context-restore protocol, docs skeleton, untracked `repos/` for third-party clones
- [topic-queue](agent/skills/topic-queue/SKILL.md) — conversational queue of topic/task cards processed in mini-sessions: cards live in a per-project `queue/` directory (one markdown file per topic, decisions recorded inside), `QUEUE.md` is the ordered index; bump/park/focus/resume workflows, research dumps kept out of chat
- [pair](agent/skills/pair/SKILL.md) — pair programmer mode: plan first, do only what is asked, pause and ask on surprises; deep dives only on explicit request
- [tutor](agent/skills/tutor/SKILL.md) — tutoring mode: Socratic, step-by-step teaching instead of giving answers outright
- [long-jobs](agent/skills/long-jobs/SKILL.md) — supervising slow commands with [pi-run](agent/bin/pi-run)/[pi-wait](agent/bin/pi-wait)/[pi-logs](agent/bin/pi-logs): one call starts and waits, returns on exit or a log match, detects early failure, stalls, and jobs that only repaint their log instead of making progress; no `sleep`-polling, no `tail -f` loops, no killing `timeout`
- [md2pdf](agent/skills/md2pdf/SKILL.md) — turning Markdown into a shareable PDF with [md2pdf](agent/bin/md2pdf): when to render a document instead of pasting it, and the options worth knowing

### Themes (`agent/themes/`)

- [catppuccin-latte](agent/themes/catppuccin-latte.json) — Catppuccin Latte (light) theme
- [catppuccin-frappe](agent/themes/catppuccin-frappe.json) — Catppuccin Frappé (dark) theme
- [catppuccin-macchiato](agent/themes/catppuccin-macchiato.json) — Catppuccin Macchiato (dark) theme
- [catppuccin-mocha](agent/themes/catppuccin-mocha.json) — Catppuccin Mocha (dark) theme

### Scripts (`agent/bin/`)

Pi puts `agent/bin/` first on `PATH` in every bash call and `bootstrap` symlinks `~/.pi` to the clone, so these need no install step.

- [md2pdf](agent/bin/md2pdf) — GitHub-flavoured Markdown → PDF (pandoc + WeasyPrint): GFM tables, task lists and footnotes, GitHub alerts, TOC, syntax highlighting, Mermaid fences, wide tables shrunk to fit
- [pi-run](agent/bin/pi-run) — start a command as a detached job with a persistent log, print its handle (`started NAME pid=… log=…`) and return immediately; one `--` argument is a shell line, several are the command and its arguments; writes the initial `NAME.status` record the `job-status` widget shows
- [pi-wait](agent/bin/pi-wait) — block until the job exits, a log line matches `-m`, a failure pattern matches `-f` (exit 3), output goes quiet (`-q`, exit 4), the job stalls, or it only repaints its log while idling (`blocked`, exit 6); `--max` stops waiting without killing the job (exit 5); publishes progress to `NAME.status` for the `job-status` widget (`--progress stdout` prints a heartbeat line every `--every` seconds instead, `off` does neither)
- [pi-logs](agent/bin/pi-logs) — list this session's jobs (`--all` for every session, `--paths` for logs only), or show one job's details; reads a fresh `NAME.status` when there is one and falls back to probing the log; states include `blocked` and `stalled`, and paint is counted, never printed
- [pi_lib.py](agent/bin/pi_lib.py) — shared job index, log reader/classifier (output vs paint), CPU and socket probes, and tail helpers for the `pi-*` scripts

Long builds and test suites otherwise get driven by `sleep N; tail log` polling, which burns minutes of wall clock with nothing visible, or by a `timeout` that kills work which was about to finish. `pi-wait` returns the moment something happens, never kills, and leaves a log that later commands can `grep` instead of re-running the build.

## Notes

- Runtime files (`agent/sessions/`, `agent/logs/`, `agent/auth.json`, `agent/models-store.json`, `agent/trust.json`, `agent/npm/`) live inside the repository but are gitignored, see `.gitignore`
- `agent/bin/fd` is a local binary and is gitignored; everything else in `agent/bin/` is committed
- `agent/auth.json` contains API keys and OAuth tokens — never commit it
- Extension tests live in `agent/tests/` and run against the real extension files via the jiti loader bundled with pi: `node --import ~/.local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti-register.mjs agent/tests/<name>.test.ts`
- The `agent/bin` helpers are stdlib Python; their log classification (output vs paint, blocked detection) and the `.status` records they publish are covered by `python3 agent/tests/pi_lib.test.py`
- The `job-status` widget's formatting and record filtering are covered by `agent/tests/job-status.test.ts` (jiti, same command as the extension tests)
