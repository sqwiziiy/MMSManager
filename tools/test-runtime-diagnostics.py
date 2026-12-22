#!/usr/bin/env python3
"""Checks for bounded, privacy-preserving operator sampling."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('diagnostics', Path(__file__).with_name('runtime-diagnostics.py'))
d = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(d)


class RuntimeDiagnostics(unittest.TestCase):
    def test_comm_is_not_exported_and_nested_closing_parenthesis_is_safe(self):
        value = "5 (noise ) private) S " + " ".join(map(str, range(1, 23)))
        data = d.parse_stat(value)
        self.assertEqual(data["start_ticks"], 19)
        self.assertEqual(data["threads"], 17)
        self.assertNotIn("private", json.dumps(data))

    def test_only_allowlisted_cgroup_keys(self):
        self.assertEqual(d.parse_events("oom_kill 4\nprivate_token abc\nmax 9\noom -12\n"), {"oom_kill":4,"max":9})

    def test_journal_never_returns_messages_and_matches_pid_only(self):
        rows = [dict(MESSAGE="Killed process 42 (java) password=do-not-export", __REALTIME_TIMESTAMP="321"),
                dict(MESSAGE="private-only journal line"),
                dict(MESSAGE="Killed process 77 (java)", __REALTIME_TIMESTAMP="322")]
        out = d.summarize_journal("\n".join(map(json.dumps, rows)), d.KERNEL_MARKERS, {42})
        self.assertEqual(out["journal_rows_scanned"], 3)
        self.assertEqual(out["classified_events_first_100"][0]["matches_selected_pid_not_starttime"], 42)
        self.assertNotIn("matches_selected_pid_not_starttime", out["classified_events_first_100"][1])
        self.assertNotIn("do-not-export", json.dumps(out))
        self.assertNotIn("private-only", json.dumps(out))

    def test_crash_report_only_extracts_header_signal(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/"report"
            path.write_text("# A fatal error has been detected by the Java Runtime Environment:\n# SIGSEGV (0xb)\n# private-path\njava_command: secret")
            alias = Path(temp)/"alias"
            alias.symlink_to(path)
            rows = d.crash_records([path,alias])
            self.assertEqual(rows[0]["fatal_signal_if_in_header"], "SIGSEGV")
            self.assertEqual(rows[1]["status"], "unavailable")
            self.assertNotIn("secret", json.dumps(rows))

    def test_pid_reuse_within_sample_is_not_attributed(self):
        before = {"start_ticks": 45, "rss_pages": 2}
        after = {"start_ticks": 48, "rss_pages": 3}
        with patch.object(d, 'descriptor_text', return_value=''), patch.object(d, 'parse_stat', side_effect=[before,after]):
            self.assertEqual(d.process_read(os.getpid()), {"status":"pid-identity-changed-during-sample"})

    def test_real_proc_guard_for_own_pid(self):
        entry = d.process_read(os.getpid())
        self.assertEqual(entry["status"], "observed")
        self.assertGreater(entry["start_ticks"], 0)
        self.assertGreater(entry["fd_count"], 0)
        self.assertNotIn("cmdline", entry)

    def test_bounded_journal_command(self):
        out, code, cut = d.read_journal_command([sys.executable,"-c","print('x'*5000)"], limit=500)
        self.assertEqual(code,0)
        self.assertTrue(cut)
        self.assertEqual(len(out),500)


if __name__ == "__main__":
    unittest.main(verbosity=2)
