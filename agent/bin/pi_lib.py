"""Shared helpers for the pi-* job scripts (pi-run, pi-wait, pi-logs).

Job layout, in the session log directory:

    index.tsv    one line per job: name, pid, started, log path, command
    <name>.log   combined stdout+stderr of the job
    <name>.rc    exit code, written when the job finishes
    <name>.status  json progress record, rewritten while a job runs (see
                 write_status); the UI reads it, so progress never has to be
                 printed into the conversation to be visible

The log directory is $PI_LOG_DIR when set, otherwise
~/.pi/agent/logs/<PI_SESSION_ID or "adhoc">. Scripts never create the parent
session directories for other sessions; they only touch their own.

Log lines are treated as opaque bytes decoded as UTF-8 with replacement, so
binary output never crashes a wait. ANSI escapes are stripped for display.

A log holds two kinds of bytes. *Output* is what the program says: segments
terminated by CR or LF that carry at least a few letters. *Paint* is what a
console would have redrawn: progress meters, prompt repaints, cursor moves —
no line break, mostly escape codes (sbt's supershell in a log looks like
twelve hundred `ESC[?2004h>....` marks on one 6 KB line). Paint never counts as
progress, so a job that only repaints is reported as blocked instead of
"still running".
"""

from __future__ import annotations

import json
import os
import re
import time
from collections import deque
from typing import Iterator

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
LINE_BREAK = re.compile(r"[\r\n]")
SAFE_NAME = re.compile(r"[^A-Za-z0-9_.-]+")
LETTERS = re.compile(r"[A-Za-z]")
POLL_INTERVAL = 0.2

MIN_LETTERS = 1  # a segment with a letter says something; without one it is paint
PENDING_CAP = 1 << 16  # unterminated blob beyond this is paint, not a line
BLOCKED_SECONDS = 30.0  # paint-only + idle cpu this long => blocked
STALLED_SECONDS = 300.0  # nothing at all + idle cpu this long => stalled
CPU_ACTIVE_SECONDS = 0.02  # cpu growth over a sample that counts as work
CPU_IDLE_SECONDS = 3.0  # no cpu for this long => the group is idle
TCP_LISTEN_FLAG = 0x10000  # SO_ACCEPTCONN in /proc/net/unix
STATUS_INTERVAL = 1.0  # how often a running job rewrites its status file
STATUS_FRESH_SECONDS = 3.0  # older than this and a status file is a leftover
HEARTBEAT_SECONDS = 5.0  # default stdout heartbeat for --progress=stdout


def strip_ansi(text: str) -> str:
    return ANSI.sub("", text)


def log_dir() -> str:
    path = os.environ.get("PI_LOG_DIR")
    if not path:
        session = os.environ.get("PI_SESSION_ID") or "adhoc"
        path = os.path.join(os.path.expanduser("~/.pi/agent/logs"), session)
    os.makedirs(path, exist_ok=True)
    return path


def index_path(directory: str | None = None) -> str:
    return os.path.join(directory or log_dir(), "index.tsv")


def sanitize(name: str) -> str:
    cleaned = SAFE_NAME.sub("-", name).strip("-.")
    return cleaned or "job"


def join_command(argv: list[str]) -> str:
    return " ".join(argv)


def fmt_duration(seconds: float) -> str:
    total = int(max(0, seconds))
    hours, rest = divmod(total, 3600)
    minutes, secs = divmod(rest, 60)
    if hours:
        return f"{hours}:{minutes:02d}:{secs:02d}"
    return f"{minutes}:{secs:02d}"


def clip(text: str, limit: int = 160) -> str:
    text = text.rstrip()
    return text if len(text) <= limit else text[: limit - 1] + "…"


def fmt_size(size: int) -> str:
    for unit, factor in (("G", 1 << 30), ("M", 1 << 20), ("K", 1 << 10)):
        if size >= factor:
            return f"{size / factor:.1f}{unit}"
    return f"{size}B"


def read_index(directory: str | None = None) -> list[dict]:
    path = index_path(directory)
    jobs: list[dict] = []
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                fields = line.rstrip("\n").split("\t")
                if len(fields) < 4:
                    continue
                jobs.append(
                    {
                        "name": fields[0],
                        "pid": int(fields[1]) if fields[1].isdigit() else None,
                        "started": float(fields[2]) if fields[2] else 0.0,
                        "log": fields[3],
                        "command": fields[4] if len(fields) > 4 else "",
                    }
                )
    except FileNotFoundError:
        pass
    return jobs


def append_index(job: dict, directory: str | None = None) -> None:
    line = "\t".join(
        [
            job["name"],
            str(job.get("pid") or ""),
            f"{job.get('started') or 0.0:.3f}",
            job["log"],
            (job.get("command") or "").replace("\t", " ").replace("\n", " "),
        ]
    )
    with open(index_path(directory), "a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def next_name(directory: str | None = None) -> str:
    highest = 0
    for job in read_index(directory):
        match = re.fullmatch(r"j(\d+)", job["name"])
        if match:
            highest = max(highest, int(match.group(1)))
    return f"j{highest + 1}"


def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def rc_path(log_path: str) -> str:
    return log_path + ".rc"


def read_rc(log_path: str) -> int | None:
    try:
        with open(rc_path(log_path), "r", encoding="utf-8") as handle:
            text = handle.read().strip()
    except FileNotFoundError:
        return None
    return int(text) if text.lstrip("-").isdigit() else None


def find_job(name: str, directory: str | None = None) -> dict | None:
    """Resolve a job by name, '-' for the newest job, or an existing log path."""
    directory = directory or log_dir()
    if name == "-":
        jobs = read_index(directory)
        return max(jobs, key=lambda job: job["started"], default=None)
    if "/" in name:
        path = os.path.abspath(name)
        return {
            "name": os.path.basename(path).removesuffix(".log"),
            "pid": None,
            "started": os.path.getmtime(path) if os.path.exists(path) else 0.0,
            "log": path,
            "command": "",
        }
    matches = [job for job in read_index(directory) if job["name"] == name]
    if matches:
        # Re-running a name supersedes the earlier run.
        return max(matches, key=lambda job: job["started"])
    path = os.path.join(directory, name + ".log")
    if os.path.exists(path):
        return {
            "name": name,
            "pid": None,
            "started": os.path.getmtime(path),
            "log": path,
            "command": "",
        }
    return None


def job_state(job: dict) -> tuple[str, int | None]:
    """Return (state, rc): running | done | unknown."""
    rc = read_rc(job["log"])
    if rc is not None:
        return "done", rc
    if job.get("pid") and not pid_alive(job["pid"]):
        return "unknown", None
    if job.get("pid"):
        return "running", None
    return "unknown", None


def last_line(log_path: str) -> str:
    lines = tail_lines(log_path, 1)
    return lines[-1] if lines else ""


def tail_lines(log_path: str, count: int, chunk: int = 65536) -> list[str]:
    """Last `count` non-empty lines, reading backwards without loading the file."""
    if count <= 0:
        return []
    try:
        with open(log_path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            data = b""
            position = size
            while position > 0 and data.count(b"\n") <= count:
                step = min(chunk, position)
                position -= step
                handle.seek(position)
                data = handle.read(step) + data
                if position == 0:
                    break
    except FileNotFoundError:
        return []
    text = strip_ansi(data.decode("utf-8", errors="replace"))
    lines = [line.rstrip() for line in text.splitlines()]
    lines = [line for line in lines if line.strip()]
    return lines[-count:]


class LogReader:
    """Incremental reader that yields new complete lines from a log file."""

    def __init__(self, log_path: str):
        self.log_path = log_path
        self.offset = 0
        self.pending = ""
        self.recent: deque[str] = deque(maxlen=200)

    def poll(self, max_bytes: int = 1 << 20) -> Iterator[str]:
        try:
            with open(self.log_path, "rb") as handle:
                handle.seek(0, os.SEEK_END)
                size = handle.tell()
                if size <= self.offset:
                    return
                if size - self.offset > max_bytes:
                    self.offset = size - max_bytes
                handle.seek(self.offset)
                data = handle.read(max_bytes)
                self.offset += len(data)
        except FileNotFoundError:
            return
        text = self.pending + strip_ansi(data.decode("utf-8", errors="replace"))
        breaks = list(LINE_BREAK.finditer(text))
        if not breaks:
            self.pending = text
            return
        complete, self.pending = text[: breaks[-1].start()], text[breaks[-1].end() :]
        for line in LINE_BREAK.split(complete):
            line = line.rstrip()
            self.recent.append(line)
            yield line

    def flush_pending(self) -> Iterator[str]:
        if self.pending.strip():
            line = self.pending.rstrip()
            self.pending = ""
            self.recent.append(line)
            yield line

    def tail(self, count: int) -> list[str]:
        lines = list(self.recent)
        return lines[-count:] if count > 0 else []


def elapsed_since(mtime: float) -> float:
    return time.time() - mtime


def file_mtime(path: str) -> float:
    try:
        return os.path.getmtime(path)
    except OSError:
        return time.time()


def is_output_line(text: str) -> bool:
    """True for something the program said, False for console paint."""
    return len(LETTERS.findall(text)) >= MIN_LETTERS


class LogStats:
    """Incremental tally of output lines against paint in a log file.

    A segment counts as output when it is terminated and carries a few letters;
    everything else is paint, counted with its bytes and with the number of
    ANSI escape marks that drew it. `paint_since_output` resets whenever real
    output arrives, so "blocked" means "it only repaints, it says nothing".
    """

    def __init__(self, log_path: str):
        self.log_path = log_path
        self.offset = 0
        self.pending = ""
        self.lines = 0
        self.repaints = 0
        self.paint_bytes = 0
        self.paint_since_output = 0
        self.last_line = ""

    def update(self, limit: int = 4 << 20) -> int:
        """Read what was appended since the last call; return the byte count."""
        try:
            size = os.path.getsize(self.log_path)
        except OSError:
            return 0
        if size <= self.offset:
            return 0
        want = min(size - self.offset, limit)
        try:
            with open(self.log_path, "rb") as handle:
                handle.seek(self.offset)
                data = handle.read(want)
        except OSError:
            return 0
        self.offset += len(data)
        raw = data.decode("utf-8", errors="replace")
        self.repaints += len(ANSI.findall(raw))
        text = self.pending + strip_ansi(raw)
        breaks = list(LINE_BREAK.finditer(text))
        if not breaks:
            self.pending = text
            self._cap_pending()
            return len(data)
        complete, self.pending = text[: breaks[-1].start()], text[breaks[-1].end() :]
        for segment in LINE_BREAK.split(complete):
            self.observe(segment)
        self._cap_pending()
        return len(data)

    def observe(self, segment: str) -> None:
        segment = segment.strip()
        if not segment:
            return
        if is_output_line(segment):
            self.lines += 1
            self.last_line = segment
            self.paint_since_output = 0
        else:
            self.paint_bytes += len(segment)
            self.paint_since_output += len(segment)

    def _cap_pending(self) -> None:
        if len(self.pending) > PENDING_CAP:
            # One endless unterminated blob (a repaint loop): count it as paint
            # and keep reading rather than growing without bound.
            self.paint_bytes += len(self.pending)
            self.paint_since_output += len(self.pending)
            self.pending = ""

    def flush_pending(self) -> None:
        segment, self.pending = self.pending, ""
        self.observe(segment)

    @property
    def output_lines(self) -> int:
        """Output lines seen, counting a line still being written."""
        return self.lines + (1 if self.pending and is_output_line(self.pending) else 0)

    @property
    def last_output(self) -> str:
        """Newest output line, including one that has no line break yet."""
        if self.pending and is_output_line(self.pending):
            return self.pending.strip()
        return self.last_line

    @property
    def paint_size(self) -> int:
        """Paint bytes seen, including a blob that is still unterminated."""
        pending = len(self.pending) if not is_output_line(self.pending) else 0
        return self.paint_bytes + pending

    @property
    def painting(self) -> bool:
        """True when the newest bytes are paint rather than an unfinished line."""
        if self.paint_since_output > 0:
            return True
        return bool(self.pending) and not is_output_line(self.pending)


def tail_output(log_path: str, count: int, window: int = 262144) -> tuple[list[str], int, int]:
    """Last `count` output lines: (lines, repaint marks, paint bytes) of the window read."""
    if count <= 0:
        return [], 0, 0
    try:
        size = os.path.getsize(log_path)
    except OSError:
        return [], 0, 0
    take = min(size, window)
    attempts = 0
    while True:
        start = max(0, size - take)
        try:
            with open(log_path, "rb") as handle:
                handle.seek(start)
                data = handle.read(take)
        except OSError:
            return [], 0, 0
        raw = data.decode("utf-8", errors="replace")
        repaints = len(ANSI.findall(raw))
        segments = [s.strip() for s in LINE_BREAK.split(strip_ansi(raw)) if s.strip()]
        if start > 0 and segments:
            segments = segments[1:]  # the first segment may be cut mid-line
        lines: list[str] = []
        paint_bytes = 0
        for segment in segments:
            if is_output_line(segment):
                lines.append(segment)
            else:
                paint_bytes += len(segment)
        if len(lines) >= count or start == 0 or attempts >= 3:
            return lines[-count:], repaints, paint_bytes
        take, attempts = take * 4, attempts + 1


def _proc_stat(pid: int) -> list[str] | None:
    """Fields after the command name in /proc/PID/stat, split into strings."""
    try:
        with open(f"/proc/{pid}/stat", "rb") as handle:
            data = handle.read()
    except OSError:
        return None
    close = data.rfind(b")")
    if close < 0:
        return None
    return data[close + 2 :].decode("utf-8", errors="replace").split()


def cpu_by_pid(pgid: int | None = None) -> dict[int, float]:
    """CPU seconds used so far by each process, optionally only one group."""
    hz = os.sysconf("SC_CLK_TCK") or 100
    result: dict[int, float] = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return result
    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        fields = _proc_stat(pid)
        if not fields or len(fields) < 13:
            continue
        try:
            pgrp = int(fields[2])
            # own cpu plus the reaped children's, so short-lived subprocesses
            # still count as activity between two samples
            cpu = sum(int(fields[index]) for index in (11, 12, 13, 14) if index < len(fields))
        except ValueError:
            continue
        if pgid is not None and pgrp != pgid:
            continue
        result[pid] = cpu / hz
    return result


class CpuTrack:
    """Accumulated CPU seconds of a process group, stable across child exits.

    Summing the live processes of a group goes backwards whenever a short-lived
    child is reaped, which reads as "idle" exactly while the group works. This
    adds the increase of each pid instead, so the total only grows.
    """

    def __init__(self, pgid: int):
        self.pgid = pgid
        self.total = 0.0
        self._seen: dict[int, float] = {}
        self._primed = False

    def sample(self) -> float:
        for pid, cpu in cpu_by_pid(self.pgid).items():
            if not self._primed:
                self._seen[pid] = cpu
                continue
            previous = self._seen.get(pid, 0.0)
            if cpu > previous:
                self.total += cpu - previous
            self._seen[pid] = max(previous, cpu)
        self._primed = True
        return self.total


def group_pids(pgid: int) -> list[int]:
    pids: list[int] = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        return pids
    for entry in entries:
        if not entry.isdigit():
            continue
        fields = _proc_stat(int(entry))
        if fields and len(fields) > 2 and fields[2].isdigit() and int(fields[2]) == pgid:
            pids.append(int(entry))
    return pids


def fd_target(pid: int, fd: str) -> str | None:
    try:
        return os.readlink(f"/proc/{pid}/fd/{fd}")
    except OSError:
        return None


def listening_socket(pgid: int | None) -> str | None:
    """Path of a unix socket the job's process group has in LISTEN state."""
    if not pgid:
        return None
    listening: dict[str, str] = {}
    try:
        with open("/proc/net/unix", "r", encoding="utf-8", errors="replace") as handle:
            next(handle, None)
            for line in handle:
                parts = line.split()
                if len(parts) < 7:
                    continue
                try:
                    flags = int(parts[3], 16)
                except ValueError:
                    continue
                if flags & TCP_LISTEN_FLAG:
                    listening[parts[6]] = parts[7] if len(parts) > 7 else ""
    except OSError:
        return None
    if not listening:
        return None
    for pid in group_pids(pgid):
        try:
            descriptors = os.listdir(f"/proc/{pid}/fd")
        except OSError:
            continue
        for descriptor in descriptors:
            target = fd_target(pid, descriptor)
            if not target or not target.startswith("socket:["):
                continue
            inode = target[len("socket:[") : -1]
            if inode in listening:
                return listening[inode] or target
    return None


def stdio_shape(pgid: int | None) -> str:
    """Short description of the job's stdin/stdout targets (for diagnostics)."""
    if not pgid:
        return ""
    parts = []
    for pid in [pgid] + group_pids(pgid):
        stdin = fd_target(pid, "0")
        if stdin is None:
            continue
        stdout = fd_target(pid, "1")
        parts.append(f"stdin={stdin} stdout={stdout or '?'}")
        break
    return parts[0] if parts else ""


def fmt_paint(repaints: int, paint_bytes: int) -> str:
    if not paint_bytes:
        return ""
    return f"{fmt_size(paint_bytes)} paint / {repaints} repaint marks"


# --- status records -------------------------------------------------------
#
# A status file is a single json object, replaced atomically, so a reader never
# sees a half-written record. States:
#
#   started   spawned by pi-run, nobody is watching it yet
#   running   somebody is waiting on it
#   blocked   alive, repaints, no output, no cpu: it waits for input forever
#   stalled   alive, no output at all, no cpu
#   exited    finished; rc holds the exit code
#
# The UI shows started/running/blocked/stalled while the pid is alive, so a
# wait that returned early (match, --max) leaves a record the UI can keep
# displaying without the wait being alive to update it.

LIVE_STATES = ("started", "running", "blocked", "stalled")


def status_path(log_path: str) -> str:
    base = log_path[:-4] if log_path.endswith(".log") else log_path
    return base + ".status"


def write_status(log_path: str, **fields) -> dict:
    """Atomically replace the status record next to a log. Never raises."""
    record = {"log": log_path, "updated": time.time()}
    record.update(fields)
    target = status_path(log_path)
    temporary = f"{target}.{os.getpid()}.tmp"
    try:
        with open(temporary, "w", encoding="utf-8") as handle:
            json.dump(record, handle)
        os.replace(temporary, target)
    except OSError:
        try:
            os.unlink(temporary)
        except OSError:
            pass
    return record


def read_status(log_path: str) -> dict | None:
    try:
        with open(status_path(log_path), "r", encoding="utf-8") as handle:
            record = json.load(handle)
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) else None


def status_fresh(record: dict | None, max_age: float = STATUS_FRESH_SECONDS) -> bool:
    if not record:
        return False
    try:
        return time.time() - float(record.get("updated") or 0) <= max_age
    except (TypeError, ValueError):
        return False
