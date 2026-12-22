#!/usr/bin/env python3
"""Isolated fail-closed regression tests. No real services, accounts or secret keys."""
import hashlib
import importlib.util
import io
import json
import os
import subprocess as sp
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode=True
spec=importlib.util.spec_from_file_location("ctl",Path(__file__).with_name("mms-agentctl.py"));ctl=importlib.util.module_from_spec(spec);spec.loader.exec_module(ctl)


class Security(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.p=Path(self.tmp.name)
        self.h=ctl.Host(self.tmp.name);self.h.secure_dir(self.h.opt)
    def archive(self,entries,links=None):
        path=self.p/"artifact.tar.gz"
        with tarfile.open(path,"w:gz") as t:
            for n,body,kind in [("entry",b"entry",tarfile.REGTYPE),("module-links.json",json.dumps(links or {}).encode(),tarfile.REGTYPE),*entries]:
                m=tarfile.TarInfo(n);m.type=kind;m.size=len(body);t.addfile(m,io.BytesIO(body))
        desc={"bytes":path.stat().st_size,"sha256":hashlib.sha256(path.read_bytes()).hexdigest()}
        dest=self.p/"out";dest.mkdir()
        return path,desc,dest,"entry"
    def test_regular(self):
        vals=self.archive([]);ctl.unpack(*vals);self.assertEqual((self.p/"out/entry").read_bytes(),b"entry")
    def test_traversal(self):
        with self.assertRaises(ValueError):ctl.unpack(*self.archive([("../outside",b"x",tarfile.REGTYPE)]))
        self.assertFalse((self.p/"outside").exists())
    def test_archive_symlink(self):
        with self.assertRaises(ValueError):ctl.unpack(*self.archive([("link",b"",tarfile.SYMTYPE)]))
    def test_hardlink(self):
        with self.assertRaises(ValueError):ctl.unpack(*self.archive([("link",b"",tarfile.LNKTYPE)]))
    def test_special(self):
        with self.assertRaises(ValueError):ctl.unpack(*self.archive([("pipe",b"",tarfile.FIFOTYPE)]))
    def test_duplicate(self):
        with self.assertRaises(ValueError):ctl.unpack(*self.archive([("entry",b"",tarfile.REGTYPE)]))
    def test_alias_escape(self):
        with self.assertRaises(ValueError):ctl.unpack(*self.archive([],{"apps/api/node_modules/module":"../../outside"}))
    def test_damage(self):
        path,ad,dest,entry=self.archive([])
        with path.open("r+b") as f:f.write(b"!")
        with self.assertRaisesRegex(ValueError,"SHA-256"):ctl.unpack(path,ad,dest,entry)
        self.assertEqual(list(dest.iterdir()),[])
    def test_expansion(self):
        with patch.object(ctl,"EXPANDED",16),self.assertRaisesRegex(ValueError,"expansion"):ctl.unpack(*self.archive([]))
    def test_ticket_permissions(self):
        p=self.p/"ticket";p.write_text("test");p.chmod(0o644)
        with self.assertRaises(ValueError):ctl.read_regular(p,128,private=True)
        p.chmod(0o600);os.link(p,self.p/"alias")
        with self.assertRaises(ValueError):ctl.read_regular(p,128,private=True)
    def test_refuse_writable_release_object(self):
        cache=self.p/"cache";cache.mkdir();f=cache/"code";f.write_text("test"); f.chmod(0o666)
        with self.assertRaisesRegex(ValueError,"permissions"):ctl.tree_digest(cache)
    def test_refuse_loose_management_file(self):
        p=self.p/"unit";p.write_text("unit");p.chmod(0o666)
        with self.assertRaises(ValueError):ctl.trusted_file(p,1024)
    def test_fence_no_stop(self):
        with patch.object(self.h,"state",return_value="active"),patch.object(self.h,"system",side_effect=AssertionError),self.assertRaisesRegex(ValueError,"stopped"):
            with self.h.fence(True): self.fail("unsafe activation")
        self.assertFalse((self.h.opt/"runtime-maintenance").exists())
    def test_fence_crash_recovery(self):
        with self.h.fence(True):
            self.assertTrue((self.h.opt/"runtime-maintenance").exists())
            (self.h.opt/"pending.json").write_text("pending")
        self.assertTrue((self.h.opt/"runtime-maintenance").exists())
    def test_serialize(self):
        a=self.h.lock()
        try:
            with self.assertRaisesRegex(ValueError,"another operator"):self.h.lock()
        finally:os.close(a)
    def test_no_lifecycle_coupling(self):
        network=ctl.unit("transport").decode();runtime=ctl.unit("runtime").decode()
        self.assertNotIn("Wants=mmsmanager",network);self.assertNotIn("PartOf=",network+runtime)
        self.assertIn("ConditionPathExists=!/opt/mmsmanager-agent/runtime-maintenance",runtime)
        for u in (network,runtime):
            self.assertIn("User=mmsmanager-agent",u);self.assertIn("NoNewPrivileges=true",u);self.assertNotIn("ExecStart=+",u)
    def test_unknown_registry(self):
        import sqlite3
        p=self.h.data/"runtime/registry.sqlite";p.parent.mkdir(parents=True)
        with sqlite3.connect(p) as c:
            c.execute("create table __drizzle_migrations(hash,created_at)")
            c.executemany("insert into __drizzle_migrations values(?,?)",[("old",i) for i in range(40)])
        p.chmod(0o600)
        with self.assertRaisesRegex(ValueError,"migration identities"):self.h.inspect_db(expected=[["approved",i] for i in range(40)])


if __name__=="__main__":unittest.main(verbosity=2)
