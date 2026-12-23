"""Isolated integration fixtures for Linux lifecycle. No system account, systemctl, sudo or real host state."""
import contextlib
import gzip
import hashlib
import io
import json
import os
import platform
import shutil
import socket
import sqlite3
import stat
import subprocess as sp
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import artifact as a
import host as h
import lifecycle as l
import package as pack


class FixtureHost(h.Host):
    def __init__(self, base):
        self.base, self.node = base, "/fixture/node"
        self.set_paths()
        self.user, self.system_calls, self.live = None, [], False
        self.busy_uid = self.fail_probe = self.local_unmigrated = False
        for p in (self.opt.parent, self.cfg.parent, self.data.parent, self.units, self.run):
            p.mkdir(exist_ok=True, parents=True)

    def state(self):
        return ("active" if self.live else "inactive") if self.unit.exists() else "absent"

    def account(self, create=False):
        if create:
            self.user = (os.getuid(), os.getgid())
        return self.user

    def no_processes(self, uid):
        a.require(not self.busy_uid, "still running")

    def system(self, *args):
        self.system_calls.append(args)

    def service(self, args, identity, **kw):
        assert tuple(identity) == self.user
        if args[0] == self.node:
            if self.local_unmigrated and "--input-type=module" in args:
                raise sp.CalledProcessError(1, args)
            if self.fail_probe:
                raise ValueError("incompatible target native runtime")
            return sp.CompletedProcess(args, 0)
        return sp.run(args, check=True, **kw)


def candidate(out, label="one", bad_ledger=False, arch=None, extra=None):
    rows = a.wire({"entries": [{"idx": 0, "when": 1001, "tag": "0000_example"}]})
    files = {"module-links.json": b"{}", "apps/web/dist/index.html": b"<html>",
             a.ENTRY: a.CONTROLLER_ENTRY + label.encode(), "apps/api/dist/deployment-preflight.js": b"export{};",
             "apps/api/dist/servers/official-software-catalog.js": b"export{};",
             "packages/shared/dist/index.js": b"export{}",
             "panel-artifact.json": a.wire(dict(format=2, product="mmsmanager-panel", deploymentRole="controller", os="Linux",
                    arch=arch or platform.machine(), nodeMajor=24, nativeLayout="sharp-sibling-v1", lockSHA256="d"*64))}
    cpu = {"x86_64": "x64", "aarch64": "arm64"}[platform.machine()]
    bi, li = "@img/sharp-linux-"+cpu, "@img/sharp-libvips-linux-"+cpu
    sharp, binding, lib = ("vendor/"+x*32 for x in "abc")
    files["module-links.json"] = a.wire({"apps/api/node_modules/sharp": sharp, sharp+"/node_modules/"+bi:binding, binding+"/node_modules/"+li:lib})
    for dest, name in ((sharp,"sharp"),(binding,bi),(lib,li)):
        files[dest+"/package.json"] = a.wire({"name":name})
    files[lib+"/lib/libvips-cpp.so.X"] = b"fixture only, never executed"
    for suffix in ("", "panel/"):
        d = "apps/api/drizzle/" + suffix
        files[d + "meta/_journal.json"] = rows
        files[d + "0000_example.sql"] = b"SELECT 2" if bad_ledger else b"SELECT 1"
    files.update(extra or {})
    with out.open("xb") as file, gzip.GzipFile(filename="", fileobj=file, mode="wb", mtime=0) as gz, tarfile.open(fileobj=gz, mode="w|") as tf:
        for name, value in sorted(files.items()):
            t = tarfile.TarInfo(name); t.size = len(value); t.mode = 0o644
            tf.addfile(t, io.BytesIO(value))
    return out, hashlib.sha256(out.read_bytes()).hexdigest()


class PanelTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.host = FixtureHost(self.base)
        self.art, self.sha = candidate(self.base / "one.tgz")
        self.next = candidate(self.base / "two.tgz", "two")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0)); self.port = s.getsockname()[1]

    def run_ctl(self, action, archive=None, **kw):
        with contextlib.redirect_stdout(io.StringIO()):
            return l.perform(self.host, action, *(archive or (None, None)), **kw)

    def install(self, origin=None):
        self.run_ctl("install", (self.art, self.sha), port=self.port, origin=origin)

    def db(self):
        p = self.host.data/"mmsmanager.sqlite"
        c = sqlite3.connect(p)
        p.chmod(0o600)
        # Real SQLite data with both canonical migration ledgers; no production DB.
        with c:
            for t, pairs in l.marker(self.host)["ledger"].items():
                c.execute(f"CREATE TABLE {t}(hash TEXT, created_at INTEGER)")
                c.executemany(f"INSERT INTO {t} VALUES(?, ?)", pairs)
            c.execute("CREATE TABLE example(x INTEGER)")
            c.execute("INSERT INTO example VALUES(73)")
        return c

    def test_repeat_install_even_while_active_never_restarts(self):
        self.install()
        tree = os.readlink(self.host.opt/"current")
        calls = self.host.system_calls[:]
        self.host.live = True
        self.install()
        self.assertEqual(os.readlink(self.host.opt/"current"), tree)
        self.assertEqual(self.host.system_calls, calls)
        with self.assertRaises(ValueError):
            self.run_ctl("install", self.next)

    def test_wrong_digest_wrong_arch_no_provision(self):
        for archive in ((self.art, "f"*64), candidate(self.base/"wrong.tgz", arch="other")):
            with self.assertRaises(ValueError):
                self.run_ctl("install", archive, port=self.port)
        self.assertIsNone(self.host.user)
        self.assertFalse(self.host.cfg.exists())

    def test_unmanaged_state_or_unit_or_account_never_adopted(self):
        for p in (self.host.data, self.host.unit):
            p.touch()
            with self.assertRaises(ValueError):
                self.install()
            p.unlink()
        self.host.account(True)
        with self.assertRaises(ValueError):
            self.install()
        self.assertFalse(self.host.cfg.exists())

    def test_port_conflict_no_changes(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", self.port)); s.listen()
            with self.assertRaisesRegex(ValueError, "port"):
                self.install()
        self.assertIsNone(self.host.user)

    def test_failed_native_probe_preserves_current(self):
        self.install(); self.db().close()
        self.host.fail_probe = True
        with self.assertRaisesRegex(ValueError, "native"):
            self.run_ctl("update", self.next)
        self.assertEqual(l.current(self.host, l.marker(self.host)), self.sha)
        self.assertFalse((self.host.cfg/"maintenance").exists())

    def test_unrecognized_migration_refused_before_changes(self):
        self.install(); self.db().close()
        with self.assertRaisesRegex(ValueError, "migration"):
            self.run_ctl("update", candidate(self.base/"different.tgz", bad_ledger=True))
        self.assertEqual(l.current(self.host, l.marker(self.host)), self.sha)

    def test_unknown_existing_db_or_missing_db_never_activated(self):
        self.install()
        with self.assertRaises(sp.CalledProcessError):
            self.run_ctl("update", self.next)
        self.assertEqual(l.current(self.host, l.marker(self.host)), self.sha)
        # Verify the original installation (manually acknowledging the protective fence).
        (self.host.cfg/"maintenance").unlink()
        c = self.db()
        c.execute("UPDATE __drizzle_migrations SET hash='unexpected'"); c.commit(); c.close()
        with self.assertRaises(sp.CalledProcessError):
            self.run_ctl("update", self.next)
        self.assertEqual(l.current(self.host, l.marker(self.host)), self.sha)

    def test_retained_world_config_wal_snapshot_update_uninstall_reinstall(self):
        self.install()
        c = self.db()
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("INSERT INTO example VALUES(74)"); c.commit()
        os.chmod(self.host.data/"mmsmanager.sqlite-wal", 0o600)
        os.chmod(self.host.data/"mmsmanager.sqlite-shm", 0o600)
        (self.host.data / "servers").mkdir(mode=0o700)  # preserved legacy game data
        world = self.host.data/"servers/fixture-world.dat"; world.write_bytes(os.urandom(16384))
        before = hashlib.sha256(world.read_bytes()).hexdigest()
        cfg = (self.host.cfg/"panel.env").read_bytes()
        self.run_ctl("update", self.next)
        snap, = (self.host.data/"installer-snapshots").glob("*.sqlite")
        with sqlite3.connect(snap) as copy:
            self.assertEqual(copy.execute("SELECT x FROM example ORDER BY x").fetchall(), [(73,), (74,)])
            self.assertEqual(copy.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        c.close()
        self.assertEqual(snap.stat().st_mode & 0o777, 0o600)
        self.assertEqual(l.current(self.host, l.marker(self.host)), self.next[1])
        self.run_ctl("uninstall")
        self.assertFalse(self.host.unit.exists()); self.assertFalse(self.host.opt.exists())
        self.assertTrue(snap.exists()); self.assertIsNotNone(self.host.user)
        self.run_ctl("install", self.next)
        self.assertEqual(hashlib.sha256(world.read_bytes()).hexdigest(), before)
        self.assertEqual((self.host.cfg/"panel.env").read_bytes(), cfg)
        self.assertTrue(all(not any("agent" in arg for arg in args) for args in self.host.system_calls))

    def test_modified_unit_and_unsafe_state_refused(self):
        self.install()
        self.host.data.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "private"):
            self.run_ctl("uninstall")
        self.host.data.chmod(0o700)
        self.host.unit.write_text("custom")
        with self.assertRaisesRegex(ValueError, "modified"):
            self.run_ctl("uninstall")
        self.assertTrue(self.host.opt.exists())

    def test_quiescence_failure_no_gratuitous_boot_fence(self):
        self.install()
        self.host.busy_uid = True
        with self.assertRaisesRegex(ValueError, "running"):
            self.run_ctl("uninstall")
        self.assertFalse((self.host.cfg/"maintenance").exists())
        self.assertTrue(self.host.unit.exists())

    def test_reconfigure_origin_preserved_and_preflight_validates_conflicts(self):
        self.install("https://panel.example.test")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]
            for action in ("reconfigure", "preflight"):
                with self.assertRaisesRegex(ValueError, "port"):
                    self.run_ctl(action, port=p)
        self.assertFalse((self.host.cfg/"maintenance").exists())
        self.run_ctl("reconfigure", port=p)
        self.assertEqual(l.marker(self.host)["config"], {"port": p, "origin": "https://panel.example.test"})

    def test_alpha3_managed_import_setting_survives_port_change(self):
        self.install()
        cfg = self.host.cfg / "panel.env"
        cfg.write_bytes(cfg.read_bytes() + h.LEGACY_IMPORT_ENV)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
        self.run_ctl("reconfigure", port=port)
        self.assertTrue(cfg.read_bytes().endswith(h.LEGACY_IMPORT_ENV))
        self.assertIn(f"MMSMANAGER_API_PORT={port}\n".encode(), cfg.read_bytes())

    def test_unit_exact_privilege_shutdown_state_and_layout(self):
        self.install()
        text = self.host.unit.read_text()
        for line in ("User=mmsmanager-panel", "Group=mmsmanager-panel", "KillMode=mixed", "SendSIGKILL=no",
                     "ProtectSystem=strict", "NoNewPrivileges=true", "ReadWritePaths=/var/lib/mmsmanager-panel",
                     "ExecStart=/usr/bin/node /opt/mmsmanager-panel/current/apps/api/dist/server.js",
                     "ConditionPathExists=!/etc/mmsmanager-panel/maintenance", "UMask=0077"):
            self.assertIn(line, text.splitlines())
        self.assertEqual((self.host.cfg/"panel.env").stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.host.data.stat().st_mode & 0o777, 0o700)
        self.assertFalse((self.host.data/"imports").exists())
        self.assertFalse((self.host.data/"servers").exists())
        self.assertIn("Environment=MMSMANAGER_PANEL_MODE=controller", text.splitlines())
        self.assertNotIn("MMSMANAGER_E2E", (self.host.cfg/"panel.env").read_text())
        self.assertNotIn("MMSMANAGER_IMPORT_ROOTS", (self.host.cfg/"panel.env").read_text())

    def test_bootstrap_diagnostic_location_only_not_remint(self):
        with self.assertRaisesRegex(ValueError, "no managed panel"):
            self.run_ctl("bootstrap-location")
        self.install()
        token = self.host.data / "bootstrap-token"
        token.write_text("fixture-private-value")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            l.perform(self.host, "bootstrap-location")
        self.assertEqual(buf.getvalue().strip(), str(token))
        self.assertEqual(token.read_text(), "fixture-private-value")

    def test_packaged_entry_rejects_legacy_before_loading_server(self):
        node = shutil.which("node")
        self.assertIsNotNone(node)
        self.install()
        # Check the role boundary of the installed fixture before inert application code.
        # No JVM, real data or actual services involved.
        run = self.base / "entry-qa"; run.mkdir()
        (run / "package.json").write_text('{"type":"module"}')
        binary = (self.host.opt / "current" / a.ENTRY).read_bytes()
        self.assertEqual(binary, a.CONTROLLER_ENTRY + b"one")
        (run / "server.js").write_bytes(binary[:-3] + b"console.log(process.env.MMSMANAGER_PANEL_MODE)")
        for mode, ok in ((None, True), ("controller", True), ("legacy-local", False), ("other", False)):
            env = {"PATH":os.environ["PATH"]}
            if mode: env["MMSMANAGER_PANEL_MODE"] = mode
            result = sp.run([node, "server.js"], cwd=run, env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode == 0, ok)
            self.assertEqual(result.stdout.strip(), "controller" if ok else "")
            if not ok: self.assertIn("controller-only", result.stderr)

    def test_node_components_and_noncontroller_entry_are_refused(self):
        for i, extra in enumerate(({a.SUPERVISOR: b"x"}, {a.WORLD_HELPER: b"x"},
                                   {"apps/agent/dist/main.js": b"x"}, {a.ENTRY: b"old server entry"})):
            with self.assertRaises(ValueError):
                self.run_ctl("install", candidate(self.base / f"bad{i}.tar.gz", extra=extra), port=self.port)
        self.assertFalse(self.host.cfg.exists())

    def test_unmigrated_inventory_does_not_activate_or_leave_boot_fence(self):
        self.install(); self.db().close()
        self.host.local_unmigrated = True
        with self.assertRaisesRegex(ValueError, "not verified for controller"):
            self.run_ctl("update", self.next)
        self.assertEqual(l.current(self.host, l.marker(self.host)), self.sha)
        self.assertFalse((self.host.cfg / "maintenance").exists())
        self.assertFalse((self.host.opt / "releases" / self.next[1]).exists())

    def test_insecure_origin_invalid_port(self):
        for bad in ("http://host.test", "https://host.test/x", "https://u@host.test", "https://*.test", "https://host.test:443"):
            with self.assertRaises(ValueError):
                h.configuration(4174, bad)
        with self.assertRaises(ValueError):
            h.configuration(2, None)

    def test_missing_tools_or_failed_locked_build_does_not_publish(self):
        dest=self.base/"out.tar.gz"
        with mock.patch.object(pack.shutil, "which", return_value=None):
            with self.assertRaisesRegex(ValueError, "pnpm"):
                pack.build(dest)
        with mock.patch.object(a, "REPO", self.base), mock.patch.object(pack.shutil, "which", side_effect=lambda n:n), \
             mock.patch.object(pack.sp, "check_output", side_effect=["v24.0.0\n","11.0.0\n"]), \
             mock.patch.object(pack.sp, "run", side_effect=sp.CalledProcessError(1,"pnpm")) as run:
            with self.assertRaises(sp.CalledProcessError):
                pack.build(dest)
            self.assertEqual(run.call_args.args[0],["pnpm","install","--frozen-lockfile"])
        self.assertFalse(dest.exists())

    def test_native_libvips_is_single_relative_sibling_to_verified_locked_package(self):
        self.install()
        release = self.host.opt / "releases" / self.sha
        cpu = {"x86_64":"x64","aarch64":"arm64"}[platform.machine()]
        alias = release / "vendor" / ("sharp-libvips-linux-"+cpu)
        self.assertTrue(alias.is_symlink())
        self.assertEqual(os.readlink(alias), "c"*32)
        self.assertEqual((alias/"lib/libvips-cpp.so.X").read_bytes(), b"fixture only, never executed")

    def test_system_runtime_must_not_traverse_writable_sdk_directory(self):
        sysroot = self.base / "pretend-system"; sysroot.mkdir()
        bindir = sysroot / "bin"; bindir.mkdir()
        sdk = sysroot / "sdk"; sdk.mkdir()
        real = sdk / "node"; real.write_text("fixture, never executed"); real.chmod(0o755)
        (bindir / "node").symlink_to("../sdk/node")
        self.assertEqual(h.system_executable(bindir/"node", sysroot, os.getuid()), real)
        sdk.chmod(0o777)
        with self.assertRaisesRegex(ValueError, "unsafe"):
            h.system_executable(bindir/"node", sysroot, os.getuid())

    def test_build_rejects_root(self):
        with mock.patch.object(os, "geteuid", return_value=0):
            with self.assertRaisesRegex(ValueError, "root"):
                pack.build(self.base/"never.tgz")

    def test_cli_no_unprivileged_production_override(self):
        cli=[sys.executable, "-I", str(a.HERE / "panelctl.py")]
        helptext=sp.check_output(cli+["--help"],text=True)
        for word in ("install","update","uninstall","status","reconfigure","preflight"):
            self.assertIn(word,helptext)
        self.assertNotIn("--root",helptext)
        r=sp.run(cli+["uninstall"],capture_output=True,text=True)
        self.assertNotEqual(r.returncode,0);self.assertIn("--confirm",r.stderr)

if __name__ == "__main__":
    unittest.main(verbosity=2)
