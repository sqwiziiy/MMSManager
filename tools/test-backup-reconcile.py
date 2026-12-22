#!/usr/bin/env python3
"""Python standard-library regression tests for the offline, read-only inspector."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import struct
import tempfile
import unittest
from uuid import uuid4

spec = importlib.util.spec_from_file_location('backup_reconcile', Path(__file__).with_name('backup-reconcile.py'))
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class Reconciliation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.server, self.bid = str(uuid4()), str(uuid4())
        self.db = self.root/'registry.sqlite'
        with sqlite3.connect(self.db) as c:
            c.execute('create table local_servers(id text primary key)')
            c.execute('insert into local_servers values(?)', (self.server,))
            c.execute('create table local_server_backups(id text primary key,server_id text,directory_name text,archive_sha256 text,manifest_sha256 text)')
        self.db.chmod(0o600)
        self.rootdir = self.root/'server-backups'
        self.parent = self.rootdir/self.server
        for d in (self.rootdir, self.parent, self.parent/self.bid):
            d.mkdir(mode=0o700)
        self.ad = self.parent/self.bid
        b, name = b'isolated world bytes', b'level.dat'
        digest = hashlib.sha256(b).digest()
        data = (b'MMSBACK1'+struct.pack('>BIIqQ',1,len(name),0o600,3,len(b))+name+b+digest
                +bytes(25)+struct.pack('>IQ',1,len(b))+b'MMSBEND1')
        self.ah = hashlib.sha256(data).hexdigest()
        manifest = dict(version=1, backupId=self.bid,serverId=self.server,kind='manual',archiveSizeBytes=len(data),
                        archiveSha256=self.ah,entryCount=1, fileCount=1,totalFileBytes=len(b),
                        entries=[dict(path='level.dat',kind='file',mode=0o600,modifiedAtMs=3,sizeBytes=len(b),sha256=digest.hex())])
        self.archive, self.manifest = self.ad/'snapshot.mmsbackup', self.ad/'manifest.json'
        self.archive.write_bytes(data)
        self.manifest.write_text(json.dumps(manifest))
        self.mh = hashlib.sha256(self.manifest.read_bytes()).hexdigest()
        self.archive.chmod(0o600)
        self.manifest.chmod(0o600)

    def report(self):
        return check.inspect(str(self.root),self.server,1)

    def register(self, server=None):
        with sqlite3.connect(self.db) as c:
            c.execute('insert into local_server_backups values(?,?,?,?,?)',(self.bid,server or self.server,self.bid,self.ah,self.mh))

    def test_self_consistency_is_not_registration(self):
        before = self.db.read_bytes()
        result = self.report()['records'][0]
        self.assertEqual((result['status'],result['archiveSha256'],result['files']),('unregistered_self_consistent',self.ah,1))
        self.assertEqual(self.db.read_bytes(), before)
        self.assertEqual(set(p.name for p in self.root.iterdir()),{'server-backups','registry.sqlite'})
        self.register()
        self.assertEqual(self.report()['records'][0]['status'],'registered_matches')

    def test_missing_and_corrupt_are_not_verified(self):
        self.register()
        self.archive.write_bytes(self.archive.read_bytes()[:-2])
        self.assertEqual(self.report()['records'][0]['status'],'not_verified')
        self.ad.rename(self.parent/'.quarantine')
        result = self.report()
        self.assertEqual(result['records'][0]['status'],'registered_missing')
        self.assertEqual(result['unexaminedNonInventoryEntries'],1)

    def test_wrong_owner_scope_and_mismatched_hash(self):
        self.register(str(uuid4()))
        self.assertEqual(self.report()['records'][0]['reason'],'inventory_scope_conflict')
        with sqlite3.connect(self.db) as c:
            c.execute('update local_server_backups set server_id=?,archive_sha256=?',(self.server,'0'*64))
        self.assertEqual(self.report()['records'][0]['reason'],'inventory_digest_mismatch')

    def test_refuse_link_and_uncheckpointed_db(self):
        os.link(self.archive,self.root/'external-link')
        self.assertEqual(self.report()['records'][0]['status'],'not_verified')
        (self.root/'external-link').unlink()
        self.archive.unlink()
        self.archive.symlink_to(self.manifest)
        self.assertEqual(self.report()['records'][0]['status'],'not_verified')
        (self.root/'registry.sqlite-wal').touch()
        with self.assertRaisesRegex(check.Refused,'without_sidecars'):
            self.report()

    def test_read_budget_is_fail_closed(self):
        with self.archive.open('ab') as out:
            out.write(bytes(1024**2))
        self.assertEqual(self.report()['records'][0]['reason'],'inspection_byte_budget_exhausted')


if __name__ == '__main__':
    unittest.main()
