#!/usr/bin/env python3
"""Read-only, bounded runtime diagnostics for the operator's own Linux processes."""

import argparse
import collections
import datetime
import errno
import json
import os
import re
import selectors
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

PROC = Path("/proc")
CGROUP = Path("/sys/fs/cgroup")
UNITS = ("mmsmanager-agent.service", "mmsmanager-agent-runtime.service",
         "mmsmanager.service")
MAX_READ = 24 * 1024
MEMORY_KEYS = frozenset(("low", "high", "max", "oom", "oom_kill", "oom_group_kill"))
KERNEL_MARKERS = {
    "oom_report": re.compile(r"(?:out of memory|oom-kill| invoked oom-killer)", re.I),
    "killed_process": re.compile(r"\bKilled process ([0-9]{1,10})\b", re.I),
    "jvm_fault": re.compile(r"\bjava(?:\[[0-9]+\])?:?\s+.*\b(?:segfault|general protection)\b", re.I),
}
UNIT_EXIT = re.compile(r"\bcode=(exited|killed|dumped),\s*status=([0-9]{1,3})(?:/([A-Z][A-Z0-9]{1,15}))?\b")
UNIT_MARKERS = {
    "oom_report": re.compile(r"\boom[- ]kill(?:er|ed)?\b|\bout of memory\b", re.I),
    "exited": re.compile(r"\b(?:process exited|failed with result)\b", re.I),
    "stopping": re.compile(r"^Stopping\b|\bstopping service\b", re.I),
    "started": re.compile(r"^Started\b", re.I),
    "signal": re.compile(r"\b(?:code=killed|signal=(?:SIG)?(?:TERM|KILL|SEGV|ABRT|INT))\b", re.I),
}


def utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def descriptor_text(path, max_bytes=MAX_READ):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise OSError(errno.EINVAL, "not a regular diagnostic file")
        v = stream.read(max_bytes + 1)
        if len(v) > max_bytes:
            raise OSError(errno.EFBIG, "diagnostic file too large")
        return v.decode("utf-8", "replace")


def status(exc):
    if isinstance(exc, FileNotFoundError):
        return "absent"
    if isinstance(exc, PermissionError):
        return "permission-denied"
    return "unavailable"


def parse_stat(text):
    # The comm field can contain both spaces and ')'; do not emit its value.
    paren = text.rfind(")")
    if paren < 0:
        raise ValueError("invalid proc stat")
    f = text[paren + 2:].split()
    if len(f) < 22 or len(f[0]) != 1:
        raise ValueError("invalid proc stat")
    return {"state": f[0], "ppid": int(f[1]), "pgid": int(f[2]), "sid": int(f[3]),
            "cpu_user_ticks": int(f[11]), "cpu_sys_ticks": int(f[12]), "threads": int(f[17]),
            "start_ticks": int(f[19]), "rss_pages": int(f[21])}


def parse_events(text):
    values = {}
    for line in text.splitlines():
        bits = line.split()
        if len(bits) == 2 and bits[0] in MEMORY_KEYS and bits[1].isdigit():
            values[bits[0]] = int(bits[1])
    return values


def group_data(procdir):
    try:
        lines = descriptor_text(procdir / "cgroup", 16 * 1024).splitlines()
        raw = next((line[3:] for line in lines if line.startswith("0::")), None)
        if raw is None:
            return {"status": "v2-not-available"}
        if not raw.startswith("/") or any(part in (".", "..") for part in raw.split("/")):
            return {"status": "unsafe-path-ignored"}
        root = CGROUP.resolve(strict=True)
        directory = (root / raw.lstrip("/")).resolve(strict=True)
        if not directory.is_relative_to(root):
            return {"status": "unsafe-path-ignored"}
        answer = {"status": "available"}
        for name in ("memory.events", "memory.events.local", "memory.current", "memory.max", "memory.peak"):
            try:
                contents = descriptor_text(directory / name, 8192)
                if name.startswith("memory.events"):
                    answer[name] = parse_events(contents)
                else:
                    value = contents.strip()
                    answer[name] = value if value == "max" else int(value)
            except (OSError, ValueError):
                answer[name] = None
        return answer
    except OSError as exc:
        return {"status": status(exc)}


def process_read(pid):
    d = PROC / str(pid)
    try:
        first = parse_stat(descriptor_text(d / "stat", 8192))
        result = dict(first)
        result["status"] = "observed"
        result["rss_bytes"] = max(0, first["rss_pages"]) * os.sysconf("SC_PAGE_SIZE")
        del result["rss_pages"]
        # Never read environment, argv, fd link destinations, command names, or maps.
        try:
            with os.scandir(d / "fd") as it:
                fd_count = 0
                for _ in it:
                    fd_count += 1
                    if fd_count > 100_000:
                        break
                result["fd_count"] = fd_count if fd_count <= 100_000 else None
                if fd_count > 100_000:
                    result["fd_status"] = "limit-exceeded"
        except OSError:
            result["fd_count"] = None
        try:
            text = descriptor_text(d / "io", 8192)
            result["io_bytes"] = {name: int(value.strip()) for name, value in
                                  (line.split(":", 1) for line in text.splitlines() if ":" in line)
                                  if name in ("read_bytes", "write_bytes") and value.strip().isdigit()}
        except OSError:
            result["io_bytes"] = None
        result["cgroup_v2"] = group_data(d)
        last = parse_stat(descriptor_text(d / "stat", 8192))
        if last["start_ticks"] != first["start_ticks"]:
            return {"status": "pid-identity-changed-during-sample"}
        return result
    except OSError as exc:
        return {"status": status(exc)}
    except ValueError:
        return {"status": "unparseable-proc-stat"}


def summarize_journal(output, markers, pids):
    matches = collections.Counter()
    events = []
    total = 0
    for line in output.splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(row, dict):
            continue
        msg = row.get("MESSAGE")
        if not isinstance(msg, str):
            continue
        total += 1
        kinds = []
        matched_pid = None
        for key, pattern in markers.items():
            found = pattern.search(msg[:8192])
            if not found:
                continue
            matches[key] += 1
            kinds.append(key)
            if key == "killed_process" and int(found[1]) in pids:
                matched_pid = int(found[1])
        if kinds and len(events) < 100:
            timestamp = row.get("__REALTIME_TIMESTAMP")
            stamp = int(timestamp) if isinstance(timestamp, str) and timestamp.isdigit() else None
            event = {"time_us_utc": stamp, "categories": kinds}
            if matched_pid is not None:
                event["matches_selected_pid_not_starttime"] = matched_pid
            if markers is UNIT_MARKERS:
                code = UNIT_EXIT.search(msg[:8192])
                if code:
                    event["service_exit_class"] = code[1]
                    event["service_status_number"] = int(code[2])
                    if code[3] in ("KILL", "TERM", "SEGV", "ABRT", "BUS", "INT", "QUIT", "PIPE", "OOM", "SUCCESS"):
                        event["service_status_name"] = code[3]
            events.append(event)
    return {"journal_rows_scanned": total, "categories": dict(matches),
            "classified_events_first_100": events, "raw_messages_included": False}


def read_journal_command(args, limit=4 * 1024 * 1024, timeout=8):
    result = bytearray()
    truncated = False
    deadline = time.monotonic() + timeout
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          stdin=subprocess.DEVNULL) as child, selectors.DefaultSelector() as poll:
        if child.stdout is None:
            raise OSError("journal pipe unavailable")
        poll.register(child.stdout, selectors.EVENT_READ)
        try:
            while True:
                left = deadline - time.monotonic()
                if left <= 0 or not poll.select(left):
                    raise TimeoutError("journal read timed out")
                data = os.read(child.stdout.fileno(), min(65536, limit + 1 - len(result)))
                if not data:
                    return bytes(result), child.wait(timeout=max(0.01, left)), truncated
                result.extend(data)
                if len(result) > limit:
                    truncated = True
                    child.terminate()  # only this tool's own journalctl helper
                    return bytes(result[:limit]), 0, truncated
        finally:
            if child.poll() is None:
                child.kill()  # only this tool's own journalctl helper
                child.wait()


def journal(hours, pids, kernel=False):
    executable = shutil.which("journalctl")
    if not executable:
        return {"status": "journalctl-unavailable"}
    args = [executable, "--no-pager", "-q", "--output=json", "--output-fields=MESSAGE",
            "-n", "1000", "--since", f"{hours} hour ago"]
    args += ["-k"] if kernel else sum((["-u", unit] for unit in UNITS), [])
    # Never include stderr or unclassified MESSAGE text in exported diagnostics.
    try:
        output, code, truncated = read_journal_command(args)
    except (OSError, subprocess.SubprocessError):
        return {"status": "unavailable-or-timeout"}
    if code or not output.strip():
        return {"status": "empty-or-inaccessible"}
    return {"status": "available", "output_limit_reached": truncated, **summarize_journal(
        output.decode("utf-8", "replace"), KERNEL_MARKERS if kernel else UNIT_MARKERS, pids)}


def crash_records(paths):
    rows = []
    for p in paths:
        try:
            # Operator selects a single JVM fatal-error file. No glob or directory recursion.
            fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            with os.fdopen(fd, "rb") as f:
                st = os.fstat(f.fileno())
                if not stat.S_ISREG(st.st_mode):
                    rows.append({"status": "not-regular"})
                    continue
                head = f.read(12 * 1024).decode("utf-8", "replace")
            code = re.search(r"^#\s+(SIG(?:SEGV|BUS|ILL|FPE|ABRT|TRAP))\s", head, re.M)
            exists = "A fatal error has been detected by the Java Runtime Environment" in head
            rows.append({"status": "header-read", "jvm_fatal_header": exists,
                         "fatal_signal_if_in_header": code[1] if exists and code else None,
                         "size_bytes": st.st_size, "modified_unix_seconds": int(st.st_mtime)})
        except OSError as exc:
            rows.append({"status": status(exc)})
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pid", type=int, action="append", default=[], help="PID of an owned JVM/panel/agent")
    parser.add_argument("--seconds", type=int, default=30, help="sample span, 1..900")
    parser.add_argument("--interval", type=float, default=2, help="seconds, 0.5..30")
    parser.add_argument("--disk", type=Path, help="optional filesystem of the test data; path is never emitted")
    parser.add_argument("--journal", action="store_true", help="summarize only known MMSManager units")
    parser.add_argument("--kernel", action="store_true", help="optional categorized kernel journal; never raw messages")
    parser.add_argument("--hours", type=int, default=2, help="journal window, 1..24")
    parser.add_argument("--jvm-log", type=Path, action="append", default=[], help="explicit hs_err_pid file, header classification only")
    opt = parser.parse_args()
    if (sys.platform != "linux" or not 1 <= opt.seconds <= 900 or not 0.5 <= opt.interval <= 30
            or not 1 <= opt.hours <= 24 or len(opt.pid) > 16 or len(opt.jvm_log) > 8
            or any(pid <= 1 or pid > 2**31 - 1 for pid in opt.pid)):
        parser.error("Linux only; use bounded duration/interval, at most 16 positive PIDs and 8 crash logs")
    pids = set(opt.pid)
    known = {}
    def emit(obj):
        print(json.dumps({"utc": utc(), **obj}, separators=(",", ":"), ensure_ascii=True), flush=True)
    emit({"kind": "start", "linux": sys.platform, "interval_sec": opt.interval, "seconds": opt.seconds,
          "clock_ticks_per_second": os.sysconf("SC_CLK_TCK"), "selected_pids": sorted(pids)})
    start = time.monotonic()
    try:
        while True:
            sample = {}
            for pid in sorted(pids):
                item = process_read(pid)
                if item["status"] == "observed":
                    birth = item["start_ticks"]
                    if pid in known and known[pid] != birth:
                        # Keep the original identity; never silently attribute a recycled PID.
                        item = {"status": "pid-reused-not-followed", "original_start_ticks": known[pid],
                                "observed_start_ticks": birth}
                    else:
                        known[pid] = birth
                sample[str(pid)] = item
            disk = None
            if opt.disk:
                try:
                    usage = shutil.disk_usage(opt.disk)
                    disk = {"total_bytes": usage.total, "used_bytes": usage.used, "free_bytes": usage.free}
                except OSError:
                    disk = {"status": "unavailable"}
            emit({"kind": "sample", "seconds_from_start": round(time.monotonic() - start, 3),
                  "processes": sample, "disk": disk})
            wait = opt.seconds - (time.monotonic() - start)
            if wait <= 0:
                break
            time.sleep(min(opt.interval, wait))
    except KeyboardInterrupt:
        emit({"kind": "sampling-interrupted"})
    if opt.journal:
        emit({"kind": "systemd", **journal(opt.hours, pids)})
    if opt.kernel:
        emit({"kind": "kernel", **journal(opt.hours, pids, True)})
    if opt.jvm_log:
        emit({"kind": "jvm-fatal-files", "files": crash_records(opt.jvm_log)})
    emit({"kind": "end", "note": "The reader does not signal observed processes or identify their exit status."})


if __name__ == "__main__":
    main()
