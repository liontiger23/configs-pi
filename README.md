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
- [pin.ts](agent/extensions/pin.ts) — compaction-proof pinned context: pin text, files, or skills into the system prompt via `/pin`; stored per session in `<session-file>.pin.md`
- [gptplus5-provider.ts](agent/extensions/gptplus5-provider.ts) — custom provider for [GPTPlus5](https://az.gptplus5.com) (new-api gateway): prices from the public `/api/pricing` (ratio math + `tiered_expr` expression parsing), key balance (remaining budget) in the footer, provider-scoped `/gptplus5-models` price picker, context clamping for auto-compaction, GLM reasoning replay, `/gptplus5-refresh`
- [routerai-provider.ts](agent/extensions/routerai-provider.ts) — custom provider for [RouterAI](https://routerai.ru): per-provider billed pricing (cost corrected per request from the routed provider's rates), lazy per-model price refresh, `/routerai-models` price picker, ordered provider preference (`/routerai-providers`, sent as `provider.order`), GLM reasoning replay
- [telegram-notify/](agent/extensions/telegram-notify/) — one-way notifications to the user's personal Telegram bot ([index.ts](agent/extensions/telegram-notify/index.ts) + pure [core.ts](agent/extensions/telegram-notify/core.ts)): `telegram_notify` tool (send/status) with a deterministic signed header (hostname · directory · session name · session id) computed by the extension, never the model; long texts as .txt documents or ≤4096-char paragraph-boundary splits; `/telegram-notify-setup` stores the BotFather token + chat id in gitignored `auth.json` (0600, `!command` keychain keys supported); the tool never reads Telegram and never asks for tokens in chat — core module is pi-free and unit-tested in [tests/telegram-notify.test.ts](agent/tests/telegram-notify.test.ts)
- [turn-timer.ts](agent/extensions/turn-timer.ts) — wall-clock run timer: measures time from prompt start until pi settles, shows live elapsed time, cost, and estimated generation tok/s in the footer, then writes a transcript summary with elapsed time, turn count, cost (total + input/output/cache split, compactions included), and average generation rate over streaming time
- [web-search/](agent/extensions/web-search/) — `web_search` and `web_fetch` tools replacing the old web-search skill, so the model never hand-writes curl to search engines: general search via the keyless Exa MCP endpoint (primary) with DuckDuckGo HTML fallback and one retry per backend; page fetching via w3m with Jina Reader as fallback for JS-heavy/bot-blocked pages; failures reported as provider failures, never as "no results exist" ([index.ts](agent/extensions/web-search/index.ts) + pure [core.ts](agent/extensions/web-search/core.ts), unit-tested in [tests/web-search.test.ts](agent/tests/web-search.test.ts))

### Skills (`agent/skills/`)

- [bootstrap](agent/skills/bootstrap/SKILL.md) — prepare an empty directory for development/investigation: git, AGENTS.md with context-restore protocol, docs skeleton, untracked `repos/` for third-party clones
- [topic-queue](agent/skills/topic-queue/SKILL.md) — conversational queue of topic/task cards processed in mini-sessions: cards live in a per-project `queue/` directory (one markdown file per topic, decisions recorded inside), `QUEUE.md` is the ordered index; bump/park/focus/resume workflows, research dumps kept out of chat
- [pair](agent/skills/pair/SKILL.md) — pair programmer mode: plan first, do only what is asked, pause and ask on surprises; deep dives only on explicit request
- [tutor](agent/skills/tutor/SKILL.md) — tutoring mode: Socratic, step-by-step teaching instead of giving answers outright

### Themes (`agent/themes/`)

- [catppuccin-latte](agent/themes/catppuccin-latte.json) — Catppuccin Latte (light) theme
- [catppuccin-frappe](agent/themes/catppuccin-frappe.json) — Catppuccin Frappé (dark) theme
- [catppuccin-macchiato](agent/themes/catppuccin-macchiato.json) — Catppuccin Macchiato (dark) theme
- [catppuccin-mocha](agent/themes/catppuccin-mocha.json) — Catppuccin Mocha (dark) theme

## Notes

- Runtime files (`agent/sessions/`, `agent/auth.json`, `agent/models-store.json`, `agent/trust.json`, `agent/npm/`) live inside the repository but are gitignored, see `.gitignore`
- `agent/auth.json` contains API keys and OAuth tokens — never commit it
- Extension tests live in `agent/tests/` and run against the real extension files via the jiti loader bundled with pi: `node --import ~/.local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti-register.mjs agent/tests/<name>.test.ts`
