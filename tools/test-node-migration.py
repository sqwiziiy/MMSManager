#!/usr/bin/env python3
"""Offline role-separation, data integrity and failure tests using the real alpha3 migrations."""
import contextlib
import errno
import importlib.util
import os
import sqlite3
import tempfile
import subprocess
import sys
import signal
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("node_migration",Path(__file__).with_name("node-migration.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Migration(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.s=self.root/"legacy"
        self.s.mkdir(mode=0o700)
        self.sid,self.node,self.user=[str(uuid.uuid4()) for _ in range(3)]
        self.games=self.s/"servers"/"alpha"
        (self.games/"world"/"region").mkdir(parents=True)
        (self.games/"world"/"level.dat").write_bytes(b"fixture-level"+b"\x00"*10)
        (self.games/"world"/"region"/"r.0.0.mca").write_bytes(bytes(range(256))*37)
        (self.games/"server.properties").write_text("level-name=world\nserver-port=25565\n",encoding="utf-8")
        (self.games/"server.jar").write_bytes(b"fixture, not a Minecraft executable")
        (self.s/"bootstrap-token.txt").write_text("TEST-CONTROLLER-ONLY",encoding="utf-8")
        self.v=self.root/"vault"; self.t=self.root/"stage"; self.c=self.root/"controller"
        self.a=self.root/"agent"; self.a.mkdir(mode=0o700)
        self.r=self.a/"runtime"
        self.rc=self.root/"receipt"
        with contextlib.closing(sqlite3.connect(self.a/"identity.sqlite")) as db:
            db.execute("CREATE TABLE identity(id INTEGER PRIMARY KEY,node TEXT,secret TEXT)")
            db.execute("INSERT INTO identity VALUES(1,?,?)",(self.node,"dummy-identity-never-copied")); db.commit()
        self.db=self.s/"mmsmanager.sqlite"
        with contextlib.closing(m.fresh_registry(self.db)) as db:
            for sql in sorted((m.MIGRATIONS/"panel").glob("*.sql")):
                db.executescript(sql.read_text())
            db.execute("INSERT INTO agent_nodes(id,name,public_key,enrolled_at) VALUES (?,?,?,?)",(self.node,"new node","non-secret fixture public key",1))
            db.execute("INSERT INTO users(id,username,username_key,display_name,role,password_hash,created_at,updated_at,password_changed_at) VALUES(?,?,?,?,?,?,?,?,?)",(self.user,"member","member","Member","member","sentinel hash","t","t","t"))
            db.execute("INSERT INTO local_servers(id,name,directory,source,software,version,jar_name,java_path,java_major,min_memory_mb,max_memory_mb,port,eula,managed,world_folders,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",(self.sid,"Alpha",str(self.games),"created","vanilla","1.21.4","server.jar","/old/private/java",21,512,1024,25565,"accepted",1,"[]","t","t"))
            db.execute("INSERT INTO server_access_grants(server_id,user_id,view_server,created_at,updated_at) VALUES(?,?,1,'t','t')",(self.sid,self.user))
            db.execute("INSERT INTO local_server_runtime(server_id,status,updated_at,last_exit_code) VALUES(?,'stopped','t',0)",(self.sid,))
            db.execute("INSERT INTO local_server_automation(server_id,backup_enabled,frequency,local_time,time_zone,updated_at) VALUES(?,1,'daily','04:05','UTC','t')",(self.sid,))
            db.execute("INSERT INTO local_server_events(server_id,action,outcome,occurred_at,detail) VALUES(?,'fixture','success','t','immutable historical record')",(self.sid,))
            self.recovery=str(uuid.uuid4())
            f=self.s/"server-file-recoveries"/self.sid/(self.recovery+".bin")
            f.parent.mkdir(parents=True)
            f.write_bytes(b"archived fixture text")
            db.execute("INSERT INTO local_server_file_recoveries(id,server_id,original_path,file_name,sha256,size_bytes,created_at) VALUES(?,?,?,?,?,?,?)",(self.recovery,self.sid,"readme.txt",f.name,m.sha_file(f),f.stat().st_size,"t"))
            self.back=str(uuid.uuid4())
            base=self.s/"server-backups"/self.sid/self.back
            base.mkdir(parents=True)
            file=base/"snapshot.mmsbackup"; file.write_bytes(b"fixture archive, not an actual backup format")
            meta=base/"manifest.json";meta.write_bytes(b'{"fixture":true}')
            db.execute("INSERT INTO local_server_backups(id,server_id,kind,directory_name,created_at,archive_size_bytes,manifest_size_bytes,world_paths_json,archive_sha256,manifest_sha256,entry_count,file_count,total_file_bytes,excluded_count) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",(self.back,self.sid,"manual",self.back,"t",file.stat().st_size,meta.stat().st_size,"[]",m.sha_file(file),m.sha_file(meta),1,1,1,0))
            db.commit()

    def stage(self):
        self.d=m.snapshot(self.s,self.v,self.s)
        self.k=m.stage(self.v,self.t,self.node,self.r,self.d)

    def test_roundtrip_preserves_ids_data_history_and_denies_automatic_grants(self):
        original=m.tree(self.s); ident=m.sha_file(self.a/"identity.sqlite")
        self.stage()
        self.assertEqual(m.vault_info(self.v)[0]["digest"],m.digest(original))
        m.publish(self.t,self.k)
        self.assertEqual(m.tree(self.games),m.tree(self.r/"servers"/"alpha"))
        self.assertEqual(m.tree(self.s/"server-backups"),m.tree(self.r/"server-backups"))
        self.assertFalse((self.r/"bootstrap-token.txt").exists())
        with contextlib.closing(m.sqlite(self.r/"registry.sqlite")) as q:
            self.assertEqual(tuple(q.execute("SELECT id,directory,java_path,java_selection_mode FROM local_servers").fetchone()),(self.sid,str(self.r/"servers/alpha"),None,"auto"))
            self.assertEqual(q.execute("SELECT count(*) FROM users").fetchone()[0],0)
            self.assertEqual(q.execute("SELECT backup_enabled FROM local_server_automation").fetchone()[0],0)
            self.assertEqual(q.execute("SELECT last_exit_code FROM local_server_runtime").fetchone()[0],0)
        pin=m.receipt(self.t,self.k,self.rc)
        m.activate(self.v,self.rc,self.c,pin,self.s)
        self.assertEqual(m.tree(self.s),original)
        self.assertEqual(m.sha_file(self.a/"identity.sqlite"),ident)
        with contextlib.closing(m.sqlite(self.c/"mmsmanager.sqlite")) as q:
            self.assertEqual(q.execute("SELECT count(*) FROM remote_access_grants").fetchone()[0],0)
            self.assertEqual(q.execute("SELECT user_id FROM server_access_grants").fetchone()[0],self.user)
            self.assertEqual(q.execute("SELECT detail FROM local_server_events").fetchone()[0],"immutable historical record")
            self.assertEqual(tuple(q.execute("SELECT server_id,destination_node,snapshot_digest FROM "+m.LEDGER).fetchone()),(self.sid,self.node,self.d))
        self.assertFalse((self.c/"servers").exists())
        self.assertTrue((self.c/"bootstrap-token.txt").exists())

    def test_running_and_retained_local_are_export_only(self):
        with sqlite3.connect(self.db) as q:
            q.execute("UPDATE local_server_runtime SET status='running', process_pid=123")
            q.execute("UPDATE local_servers SET removed_at='t'")
        p=m.inspect(self.s,self.s)
        self.assertTrue(any("runtime" in x for x in p["blockers"]))
        self.assertTrue(any("retained" in x for x in p["blockers"]))
        d=m.snapshot(self.s,self.v,self.s)
        with self.assertRaises(m.Refused):m.stage(self.v,self.t,self.node,self.r,d)
        self.assertFalse(self.t.exists())

    def test_archive_sha_mismatch_cannot_stage(self):
        (self.s/"server-backups"/self.sid/self.back/"snapshot.mmsbackup").write_bytes(b"corrupt")
        with self.assertRaisesRegex(m.Refused,"checksum"):self.stage()
        self.assertFalse(self.t.exists());self.assertFalse(self.r.exists())

    def test_missing_recovery_bytes_blocks_registry_copy(self):
        (self.s/"server-file-recoveries"/self.sid/(self.recovery+".bin")).unlink()
        with self.assertRaises((m.Refused,OSError)):self.stage()
        self.assertFalse(self.t.exists());self.assertFalse(self.r.exists())

    def test_software_recovery_fence_and_backup_delete_intent(self):
        with sqlite3.connect(self.db) as db:
            db.execute("INSERT INTO local_server_events(server_id,action,outcome,occurred_at,detail) VALUES(?,'server-software-recovery-required','failure','t','fence')",(self.sid,))
            db.execute("INSERT INTO backup_deletions VALUES(?,?,?,'t')",(self.back,self.sid,self.user))
        blockers=m.inspect(self.s,self.s)["blockers"]
        self.assertTrue(any("core rollback" in x for x in blockers))
        self.assertTrue(any("backup_deletions" in x for x in blockers))
        with self.assertRaisesRegex(m.Refused,"eligible"):self.stage()
        self.assertFalse(self.t.exists())

    def test_stale_source_never_becomes_controller(self):
        self.stage()
        m.publish(self.t,self.k)
        pin=m.receipt(self.t,self.k,self.rc)
        (self.s/"servers/alpha/world/level.dat").write_bytes(b"newer owner data after snapshot")
        with self.assertRaisesRegex(m.Refused,"changed since snapshot"):
            m.activate(self.v,self.rc,self.c,pin,self.s)
        self.assertFalse(self.c.exists())

    def test_disk_failure_during_copy_cannot_publish(self):
        self.stage()
        before=m.tree(self.s)
        actual=m.os.fsync
        def fail_private_write(fd):
            path=os.readlink("/proc/self/fd/"+str(fd))
            if ".node-runtime-incomplete-" in path and path.endswith("level.dat"):
                raise OSError(errno.ENOSPC,"injected failure while flushing world")
            return actual(fd)
        with patch.object(m.os,"fsync",side_effect=fail_private_write):
            with self.assertRaisesRegex(OSError,"injected failure"):m.publish(self.t,self.k)
        self.assertFalse(self.r.exists()); self.assertEqual(m.tree(self.s),before)
        m.publish(self.t,self.k)  # Only fresh private staging is retried, no prior destination replaced.

    def test_sigkill_before_directory_publication_does_not_activate(self):
        self.stage()
        before=m.tree(self.s)
        # Child dies just before the only namespace mutation that could publish the runtime.
        child=(
          "import importlib.util,os,signal,sys;"
          "s=importlib.util.spec_from_file_location('m',sys.argv[1]); "
          "m=importlib.util.module_from_spec(s);s.loader.exec_module(m);"
          "m.noreplace=lambda *args:os.kill(os.getpid(),signal.SIGKILL);"
          "m.publish(sys.argv[2],sys.argv[3])"
        )
        result=subprocess.run([sys.executable,"-B","-c",child,str(Path(m.__file__).resolve()),str(self.t),self.k],capture_output=True,timeout=15,check=False)
        self.assertEqual(result.returncode,-signal.SIGKILL,result.stderr)
        self.assertFalse(self.r.exists());self.assertEqual(m.tree(self.s),before)
        self.assertTrue(list(self.a.glob(".node-runtime-incomplete-*")))
        m.publish(self.t,self.k)

    def test_hash_pin_and_modified_staging_refused(self):
        self.stage()
        with self.assertRaisesRegex(m.Refused,"confirmation"):m.publish(self.t,"00"*32)
        (self.t/"runtime/servers/alpha/world/level.dat").write_bytes(b"changed")
        with self.assertRaisesRegex(m.Refused,"modified"):m.publish(self.t,self.k)
        self.assertFalse(self.r.exists())

    def test_existing_runtime_or_wrong_node_never_replaced(self):
        self.stage();self.r.mkdir(mode=0o700)
        with self.assertRaisesRegex(m.Refused,"replaced"):m.publish(self.t,self.k)
        self.assertEqual(list(self.r.iterdir()),[])
        self.r.rmdir()
        with sqlite3.connect(self.a/"identity.sqlite") as db:
            db.execute("UPDATE identity SET node=?",(str(uuid.uuid4()),))
        with self.assertRaisesRegex(m.Refused,"identity"):m.publish(self.t,self.k)
        self.assertFalse(self.r.exists())

    def test_no_receipt_for_changed_published_bytes(self):
        self.stage();m.publish(self.t,self.k)
        (self.r/"servers/alpha/world/level.dat").write_bytes(b"modified")
        with self.assertRaisesRegex(m.Refused,"changed"):m.receipt(self.t,self.k,self.rc)
        self.assertFalse(self.rc.exists());self.assertFalse(self.c.exists())

    def test_enospc_before_publication_leaves_original_intact(self):
        original=m.tree(self.s); self.stage()
        with patch.object(m.shutil,"disk_usage",return_value=type("Usage",(),{"free":0})()):
            with self.assertRaisesRegex(m.Refused,"space"):m.publish(self.t,self.k)
        self.assertFalse(self.r.exists());self.assertEqual(m.tree(self.s),original)

    def test_live_sqlite_and_linked_data_refused(self):
        side=self.s/"mmsmanager.sqlite-wal";side.write_bytes(b"outstanding")
        with self.assertRaisesRegex(m.Refused,"WAL"):m.snapshot(self.s,self.v,self.s)
        side.unlink()
        (self.games/"foreign").symlink_to(self.root)
        with self.assertRaisesRegex(m.Refused,"link"):m.snapshot(self.s,self.v,self.s)
        (self.games/"foreign").unlink()
        os.link(self.games/"server.properties",self.games/"hard")
        with self.assertRaisesRegex(m.Refused,"link"):m.snapshot(self.s,self.v,self.s)
        self.assertFalse(self.v.exists())

    def test_existing_agent_only_requires_no_transfer(self):
        with sqlite3.connect(self.db) as db:
            db.execute("PRAGMA foreign_keys=ON")
            # Leave populated panel account/history/identity, but no legacy-owned game.
            db.execute("DELETE FROM local_servers")
        for f in (self.s/"servers").iterdir(): f.rename(self.root/"saved-game")
        p=m.inspect(self.s,self.s)
        self.assertEqual(p["registrations"],[])
        d=m.snapshot(self.s,self.v,self.s)
        with self.assertRaisesRegex(m.Refused,"eligible"):m.stage(self.v,self.t,self.node,self.r,d)
        self.assertFalse(self.r.exists())


if __name__=="__main__":
    os.umask(0o077)
    unittest.main()
