#!/usr/bin/env python3
"""Tests for the log classification behind pi-wait and pi-logs.

Run: python3 agent/tests/pi_lib.test.py
"""

import json
import os
import sys
import tempfile
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bin"))
import pi_lib

FRAME = "\x1b[?2004h  >...."  # shaped like sbt supershell frames
PAINT = ">...."  # same thing without the surrounding spaces, for byte math
failed = 0


def check(name: str, got, want) -> None:
    global failed
    if got != want:
        failed += 1
        print(f"FAIL {name}: got {got!r}, want {want!r}")
    else:
        print(f"ok   {name}")


def write(text: str) -> str:
    handle = tempfile.NamedTemporaryFile("wb", suffix=".log", delete=False)
    handle.write(text.encode())
    handle.close()
    return handle.name


def stats_of(text: str) -> pi_lib.LogStats:
    stats = pi_lib.LogStats(write(text))
    stats.update()
    return stats


# output vs paint
check("letters are output", pi_lib.is_output_line("[info] compiling"), True)
check("a single letter is output", pi_lib.is_output_line("ok"), True)
check("frames are paint", pi_lib.is_output_line("  >....  >...."), False)
check("an empty segment is paint", pi_lib.is_output_line("   "), False)

# paint in a log
stats = stats_of("[info] one\n[info] two\n" + PAINT * 400 + "\n")
check("lines counted", stats.output_lines, 2)
check("last line", stats.last_output, "[info] two")
check("frames are not lines", stats.lines, 2)
check("paint bytes", stats.paint_size, len(PAINT) * 400)
check("repaint marks", stats.repaints, 0)
check("repaint marks with ansi", stats_of(PAINT * 4 + FRAME * 3 + "\n").repaints, 3)
check("paint after output", stats.paint_since_output > 0, True)
check("paint means blocked is possible", stats.painting, True)

# a blob with no line break at all is still paint (the sbt case)
stats = stats_of("[info] started server\n" + PAINT * 1280)
check("unterminated blob counts as paint", stats.paint_size, len(PAINT) * 1280)
check("unterminated blob is paint", stats.painting, True)
check("unterminated blob is not a line", stats.output_lines, 1)

# a real line still being written
stats = stats_of("[info] one\nDownloa")
check("partial output line counts", stats.output_lines, 2)
check("partial output line is the last", stats.last_output, "Downloa")
check("partial output is not paint", stats.painting, False)

# progress meters that redraw with CR
stats = stats_of("10%\r20%\r30%\rdone building\rcopying\rdone\n")
check("CR segments counted", stats.output_lines, 3)
check("CR progress is paint", stats.paint_size, len("10%") + len("20%") + len("30%"))

# paint after output resets when output arrives
stats = pi_lib.LogStats(write("[info] a\n" + PAINT * 10 + "\n[info] b\n" + PAINT * 10 + "\n"))
stats.update()
check("paint_since_output only after the last line", stats.paint_since_output, len(PAINT) * 10)

# tail: output only, paint reported separately
path = write("[info] a\n" + PAINT * 50 + "\n[info] b\n" + PAINT * 50)
lines, repaints, paint_bytes = pi_lib.tail_output(path, 5)
check("tail keeps output lines", lines, ["[info] a", "[info] b"])
check("tail counts repaint marks", repaints, 0)
check("tail counts repaint marks with ansi", pi_lib.tail_output(write(FRAME * 3 + "\n"), 3)[1], 3)
check("tail counts paint bytes", paint_bytes, len(PAINT) * 100)

lines, _, _ = pi_lib.tail_output(write("a\nb\nc\nd\n"), 2)
check("tail returns the last N", lines, ["c", "d"])
check("short lines survive", pi_lib.tail_output(write("ok\nno\n"), 5)[0], ["ok", "no"])

# missing log is not an error
check("missing log", pi_lib.tail_output("/nonexistent/x.log", 3), ([], 0, 0))

# cpu tracking must not go backwards when a child is reaped
samples = [{"1": 1.0, "2": 5.0}, {"1": 3.0, "2": 5.0}, {"1": 3.5}]
original = pi_lib.cpu_by_pid
pi_lib.cpu_by_pid = lambda pgid=None: samples.pop(0)
try:
    track = pi_lib.CpuTrack(1)
    first = track.sample()
    second = track.sample()
    third = track.sample()
finally:
    pi_lib.cpu_by_pid = original
check("first sample is a baseline", first, 0.0)
check("cpu grows", second, 2.0)
check("reaped children do not subtract", third, 2.5)

# status records: the transport between the scripts and the UI widget
check("status path", pi_lib.status_path("/x/job.log"), "/x/job.status")
check("status path without .log", pi_lib.status_path("/x/job"), "/x/job.status")

job_log = os.path.join(tempfile.mkdtemp(prefix="pi-status-"), "job.log")
check("missing status", pi_lib.read_status(job_log), None)
pi_lib.write_status(job_log, name="job", pid=1, state="running", lines=4)
record = pi_lib.read_status(job_log)
check("status round trip", (record["name"], record["state"], record["lines"]), ("job", "running", 4))
check("status keeps the log path", record["log"], job_log)
check("status is fresh", pi_lib.status_fresh(record), True)
check("no temp files left behind", sorted(os.listdir(os.path.dirname(job_log))), ["job.status"])

record["updated"] = time.time() - 30
with open(pi_lib.status_path(job_log), "w", encoding="utf-8") as handle:
    json.dump(record, handle)
check("old status is not fresh", pi_lib.status_fresh(pi_lib.read_status(job_log)), False)
check("no record is never fresh", pi_lib.status_fresh(None), False)

with open(pi_lib.status_path(job_log), "w", encoding="utf-8") as handle:
    handle.write("{not json")
check("broken status is ignored", pi_lib.read_status(job_log), None)
with open(pi_lib.status_path(job_log), "w", encoding="utf-8") as handle:
    handle.write("[1, 2]")
check("non-object status is ignored", pi_lib.read_status(job_log), None)

check("live states", pi_lib.LIVE_STATES, ("started", "running", "blocked", "stalled"))

check("blocked window default", pi_lib.BLOCKED_SECONDS, 30.0)
check("stalled window default", pi_lib.STALLED_SECONDS, 300.0)

print("FAILED" if failed else "all checks passed")
sys.exit(1 if failed else 0)
