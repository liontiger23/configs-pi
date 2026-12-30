---
name: long-jobs
description: Run and supervise commands that take a while (builds, test suites, native-image, ssh/podman runs, log-generating jobs) with pi-run/pi-wait/pi-logs — detached jobs, full persistent logs, return on exit or on a log match, early failure detection, stall detection, and detection of a process that is only repainting its log (waiting for input that will never come). Use instead of sleep-polling, tail loops, or a killing `timeout` whenever a command may take more than ~30 seconds or produces a lot of output.
---

# Long jobs

`agent/bin` is on `PATH` in every bash call. Three verbs:

```
pi-run  [NAME] -- CMD...      start detached, log everything, return at once
pi-wait [NAME|-] [-m RE] [-f RE] [-q SEC] [--stall SEC] [--blocked SEC] [--max SEC]   block
        [--progress ui|stdout|off]
pi-logs [--all] [--paths] [NAME]                                   inspect
```

One `--` argument is a shell command line, several are the command and its own arguments, so `pi-run b -- sbt -batch compile` and `pi-run b -- 'sbt -batch compile | tail -3'` both do what they look like.

`pi-run` prints `started NAME pid=PID log=PATH`. The job's combined stdout and stderr go to that log, which stays readable after the job ends — `grep`, `tail`, `rg` it. `pi-wait` returns on the first of: job exit, a new line matching `-m`, a new line matching `-f`, no output for `-q` seconds, the job going blocked or stalled, `--max` seconds elapsed.

**Progress goes to the UI, not into your context.** `pi-wait` rewrites a small status record next to the log (`NAME.status`), and the `job-status` extension renders it as a widget above the editor: elapsed time, size, line and paint counts, last output line, and `⚠ blocked` / `⏸ stalled` when relevant. It does not touch the footer status line. A finished job stays in the widget for a short while (or until a new job starts) with its duration and exit code, so the outcome is visible without running anything. That is the live progress the user watches. `--progress ui` (the default) publishes it without printing, so a twenty-minute build costs nothing — do not ask for a heartbeat, and do not poll to "show progress to the user"; the widget is already doing it. `--progress stdout` prints `[build2] 3:41 · 2.1M · 412 line(s) · last: Running 4/9` every `--every` seconds (default 5) — for runs with no UI attached (`pi -p`, CI, a plain terminal). `--progress off` publishes nothing.

## The rules that matter

- **One bash call, chain the verbs.** `pi-run b -- make && pi-wait b -f 'FAILED|error:' -m 'BUILD SUCCESS'`. Never start a job and then call bash again to check on it.
- **Never `sleep N` to wait, never `while kill -0`, never a `tail -f` loop.** Say what you are waiting for: `pi-wait b -m SUCCESS`, `pi-wait b -q 120` when no condition is knowable, `pi-wait b --max 600` when you only want to stop waiting.
- **Never set the bash `timeout` argument for this.** A `timeout` kills work that was about to finish; `pi-wait --max` stops waiting and leaves the job running (exit 5), and `pi-logs` still shows it later.
- **Do not pipe a long producer into `head`/`tail`/`grep`.** Its output is lost to that pipe and you will re-run the whole build to see the rest. Redirect to the job log and filter the log afterwards — filtering a finished log is free.
- **`-f` is the point of the whole thing.** A build that fails after 2 s should cost 2 s. Pass the pattern you would look for in a failure line.
- **The log is not a terminal.** Tools that draw progress meters (sbt, maven, cargo, curl) fill it with cursor-redraw junk instead of lines. Tell them to stop: `sbt -batch -Dsbt.supershell=false`, `mvn -B`, `cargo --quiet`, `CI=1`, `NO_COLOR=1`, or whatever the tool's `--no-progress` is. Progress worth watching is the `pi-wait` heartbeat, not escape codes in a log.
- **`-q` catches hangs.** A job producing no output for a while is usually blocked on stdin (pi-run gives it `/dev/null`, so prompts fail fast) or on a lock; `-q` returns as soon as the stall is detected instead of at the end of the command.
- **Read `BLOCKED` as an answer, not an error.** A log holds output lines and paint (progress meters, prompt repaints, cursor moves), and only new output or new CPU counts as progress. A job that only paints while its process group uses no CPU is waiting for input that cannot arrive — typically an interactive shell that a tool opened and that nothing will ever type into. `pi-wait` reports it after ~30 s (`--blocked SEC`, exit 6, nothing killed) together with its stdin/stdio shape, any socket it now listens on, and its last real line; `pi-logs` shows the state as `blocked`. Do not feed such a job more time: use the last real line to find out how it gets asked to stop being interactive, or stop it and ask differently.

Exit codes: `0` matched or finished rc=0 · `1` finished non-zero · `3` `-f` matched · `4` quiet or stalled · `6` blocked · `5` `--max` reached · `2` usage/unknown job. `--stall SEC` (default 300) reports a job that produces nothing and burns no CPU; `--blocked SEC` (default 30) reports one that only repaints. So `pi-wait b -m OK && grep -c '^FAIL' "$LOG"` works as a shell conditional.

Logs live in `~/.pi/agent/logs/<session>/NAME.log` (or `$PI_LOG_DIR` when set), with `NAME.log.rc` holding the exit code and `NAME.status` the progress record (jobs run under a `PI_LOG_DIR` override are logged and waited on normally, they just do not appear in the widget). Both `pi-run` and `pi-wait` print the full path as `log=…` — reuse it verbatim instead of reconstructing it; `pi-logs NAME` prints it too. Names default to `j1`, `j2`, …; reuse a name to supersede the previous run. `pi-logs` lists this session's jobs, `--all` every session.

## The case this exists for

```
pi-run aot -- native-image --target=linux-aarch64 -jar cbc-compiler.jar -o out
pi-wait aot -f 'Error|FAILED' -m 'BUILD SUCCESSFUL' --tail 30
```

Then filter the log rather than re-running the build (the path is the `log=` value the two commands above printed):

```
grep -iE '^Warning|Error' PATH/TO/aot.log | head -50
```

Waiting for a file to appear or change (a review request, a lock, a CI artifact). The file does not need to exist yet:

```
pi-wait /tmp/build/review.md -m '^FAIL|^PASS' --tail 20
```

`pi-wait` on a plain path watches that file's lines and returns when `-m`/`-f` match, or when it goes quiet with `-q`. It scans from the start of the file, so a pattern that already appeared returns immediately.
