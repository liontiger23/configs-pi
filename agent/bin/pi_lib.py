"""Shared helpers for the pi-* job scripts (pi-run, pi-wait, pi-logs).

Job layout, in the session log directory:

    index.tsv    one line per job: name, pid, started, log path, command
    <name>.log   combined stdout+stderr of the job
    <name>.rc    exit code, written when the job finishes

The log directory is $PI_LOG_DIR when set, otherwise
~/.pi/agent/logs/<PI_SESSION_ID or "adhoc">. Scripts never create the parent
session directories for other sessions; they only touch their own.

Log lines are treated as opaque bytes decoded as UTF-8 with replacement, so
binary output never crashes a wait. ANSI escapes are stripped for display.
"""

from __future__ import annotations

import os
import re
import time
from collections import deque
from typing import Iterator

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
LINE_BREAK = re.compile(r"[\r\n]")
SAFE_NAME = re.compile(r"[^A-Za-z0-9_.-]+")
POLL_INTERVAL = 0.2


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
