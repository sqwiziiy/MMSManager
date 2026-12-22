#!/usr/bin/env python3
"""Read-only comparison on a private, quiescent *copy* of an Agent runtime (Linux).
Report to stdout, never import/delete/restore. Orphan hashes prove consistency, not origin.
"""
import argparse
import contextlib
import hashlib
import json
import os
import re
import sqlite3
import stat
import struct
import sys

UUID = re.compile(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\Z')
SHA = re.compile('[0-9a-f]{64}\\Z')
DIRECTORY, FILE = os.O_DIRECTORY | os.O_NOFOLLOW, os.O_NONBLOCK | os.O_NOFOLLOW
HEADER = struct.Struct('>BIIqQ')
MiB, MAX_ITEMS = 1 << 20, 2048


class Refused(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def stamp(fd):
    s = os.fstat(fd)
    return (s.st_dev, s.st_ino, s.st_ctime_ns, s.st_mtime_ns, s.st_size)


@contextlib.contextmanager
def op(name, flags, parent=None, dev=None):
    f = os.open(name, os.O_RDONLY | flags, dir_fd=parent)
    try:
        s = os.fstat(f)
        require(s.st_uid == os.geteuid() and not (s.st_mode & 0o077), 'non_private_or_wrong_owner')
        require(dev is None or s.st_dev == dev, 'different_filesystem')
        if flags == FILE:
            require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1, 'unsafe_file')
        yield f
    finally:
        os.close(f)


def names(fd):
    with os.scandir(fd) as entries:
        result = []
        for e in entries:
            require(len(result) < MAX_ITEMS, 'directory_scan_limit')
            result.append(e.name)
        return set(result)


def safe_path(v):
    return (isinstance(v, str) and 0 < len(v.encode()) <= 4096 and '\\' not in v
            and all(c >= ' ' and c != '\x7f' and c != '\ufffd' for c in v)
            and all(k not in ('', '.', '..') and len(k.encode()) <= 255 for k in v.split('/')))


def inspect_archive(d, server, bid, budget):
    dev = os.fstat(d).st_dev
    ds = stamp(d)
    require(names(d) == {'manifest.json', 'snapshot.mmsbackup'}, 'unexpected_directory_contents')
    with op('manifest.json', FILE, d, dev) as mfd, op('snapshot.mmsbackup', FILE, d, dev) as afd:
        ms, ars = stamp(mfd), stamp(afd)
        require(0 < ms[-1] <= 16 * MiB and 0 < ars[-1] <= 256 * 1024**3, 'size_outside_inspection_limit')
        require(ms[-1] + ars[-1] <= budget[0], 'inspection_byte_budget_exhausted')
        budget[0] -= ms[-1] + ars[-1]
        with os.fdopen(os.dup(mfd), 'rb') as mh:
            mb = mh.read(ms[-1] + 1)
        require(len(mb) == ms[-1], 'manifest_changed')
        m = json.loads(mb)
        require(isinstance(m, dict) and m.get('version') == 1 and m.get('backupId') == bid
                and m.get('serverId') == server and m.get('kind') in ('manual', 'pre-restore')
                and m.get('archiveSizeBytes') == ars[-1] and SHA.fullmatch(str(m.get('archiveSha256'))),
                'manifest_identity_or_size_mismatch')
        entries = m.get('entries')
        require(isinstance(entries, list) and len(entries) == m.get('entryCount') and len(entries) <= 250000,
                'manifest_entry_count_mismatch')
        digest, paths = hashlib.sha256(), set()
        files = total = 0
        with os.fdopen(os.dup(afd), 'rb', buffering=128*1024) as a:
            def consume(n):
                b = a.read(n)
                require(len(b) == n, 'truncated_archive')
                digest.update(b)
                return b
            require(consume(8) == b'MMSBACK1', 'invalid_archive_header')
            directories = {''}
            for e in entries:
                require(isinstance(e, dict) and safe_path(e.get('path')), 'invalid_entry_path')
                name = e['path']
                require(name not in paths and name.rpartition('/')[0] in directories, 'duplicate_or_missing_parent')
                paths.add(name)
                kind, length, mode, mtime, size = HEADER.unpack(consume(HEADER.size))
                require(kind in (1, 2) and 0 < length <= 4096 and size <= ars[-1]
                        and consume(length) == name.encode() and mode == e.get('mode')
                        and mtime == e.get('modifiedAtMs') and size == e.get('sizeBytes'), 'entry_metadata_mismatch')
                if kind == 2:
                    require(e.get('kind') == 'directory' and size == 0 and e.get('sha256') is None, 'invalid_directory')
                    directories.add(name)
                else:
                    require(e.get('kind') == 'file', 'entry_type_mismatch')
                    h = hashlib.sha256()
                    left = size
                    while left:
                        n = min(left, 128*1024)
                        h.update(consume(n))
                        left -= n
                    require(consume(32) == h.digest() and e.get('sha256') == h.hexdigest(), 'entry_checksum_mismatch')
                    total += size
                    files += 1
            require(consume(25) == bytes(25) and struct.unpack('>IQ', consume(12)) == (len(entries), total)
                    and consume(8) == b'MMSBEND1' and not a.read(1), 'invalid_footer')
        require(files == m.get('fileCount') and total == m.get('totalFileBytes')
                and digest.hexdigest() == m['archiveSha256'], 'archive_checksum_or_count_mismatch')
        require((ms, ars, ds) == (stamp(mfd), stamp(afd), stamp(d)), 'source_changed')
        return dict(archiveSha256=digest.hexdigest(), manifestSha256=hashlib.sha256(mb).hexdigest(),
                    archiveBytes=ars[-1], files=files)


def check_no_journals(root):
    for suffix in ('-wal','-journal','-shm'):
        try:
            os.stat('registry.sqlite' + suffix, dir_fd=root, follow_symlinks=False)
        except FileNotFoundError:
            continue
        raise Refused('use_a_quiescent_SQLite_backup_without_sidecars')


def inspect(rootname, server, max_mib):
    require(UUID.fullmatch(server) and 1 <= max_mib <= 262144, 'invalid_server_or_budget')
    require(os.path.realpath(rootname) == os.path.abspath(rootname), 'unsafe_snapshot_root')
    res, budget = [], [max_mib * MiB]
    with op(rootname, DIRECTORY) as root:
        dev = os.fstat(root).st_dev
        rootstamp = stamp(root)
        check_no_journals(root)
        with op('registry.sqlite', FILE, root, dev) as dbfd:
            dbstamp = stamp(dbfd)
            uri = 'file:/proc/self/fd/%s?mode=ro&immutable=1' % dbfd
            with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
                db.execute('pragma query_only=ON')
                db.execute('pragma trusted_schema=OFF')
                require(all(db.execute("select 1 from sqlite_schema where name=? and type='table'", (t,)).fetchone()
                            for t in ('local_servers', 'local_server_backups')), 'unsupported_schema')
                require(db.execute('select 1 from local_servers where id=?', (server,)).fetchone(), 'server_not_in_registry')
                rows = db.execute('select id, directory_name, archive_sha256, manifest_sha256 from local_server_backups where server_id=? limit ?', (server, MAX_ITEMS+1)).fetchall()
                require(len(rows) <= MAX_ITEMS and all(UUID.fullmatch(str(r[0])) and r[0] == r[1] for r in rows),
                        'invalid_or_unbounded_inventory')
                tracked = {r[0]:r[2:] for r in rows}
                with op('server-backups', DIRECTORY, root, dev) as backups:
                    bstamp = stamp(backups)
                    try:
                        with op(server, DIRECTORY, backups, dev) as sd:
                            sstamp = stamp(sd)
                            physical = names(sd)
                            skipped = sum(1 for n in physical if not UUID.fullmatch(n))
                            for bid in sorted(set(tracked) | {n for n in physical if UUID.fullmatch(n)}):
                                if bid not in physical:
                                    res.append(dict(id=bid,status='registered_missing'))
                                    continue
                                item = dict(id=bid, registered=bid in tracked)
                                try:
                                    require(not db.execute('select 1 from local_server_backups where id=? and server_id<>?', (bid,server)).fetchone(), 'inventory_scope_conflict')
                                    with op(bid, DIRECTORY, sd, dev) as d:
                                        v = inspect_archive(d, server, bid, budget)
                                    if bid in tracked:
                                        require(tracked[bid] == (v['archiveSha256'],v['manifestSha256']), 'inventory_digest_mismatch')
                                    item.update(v, status='registered_matches' if bid in tracked else 'unregistered_self_consistent')
                                except (Refused, OSError, ValueError, UnicodeError, RecursionError, struct.error) as e:
                                    item.update(status='not_verified', reason=str(e) if isinstance(e, Refused) else 'unsafe_unreadable_or_malformed')
                                res.append(item)
                            require(sstamp == stamp(sd), 'source_changed')
                    except FileNotFoundError:
                        # Only absence of this server directory means the inventory files are missing.
                        try:
                            os.stat(server, dir_fd=backups, follow_symlinks=False)
                        except FileNotFoundError:
                            skipped = 0
                            res = [dict(id=i,status='registered_missing') for i in sorted(tracked)]
                        else:
                            raise Refused('source_changed')
                    require(bstamp == stamp(backups), 'source_changed')
            require(dbstamp == stamp(dbfd), 'source_changed')
        check_no_journals(root)
        require(rootstamp == stamp(root), 'source_changed')
    return dict(schema=1, server=server, mode='read-only-offline-copy', records=res, unexaminedNonInventoryEntries=skipped,
                note='Self-consistency is not proof of origin, backup eligibility, or authorization to restore.')


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--offline-runtime-copy', required=True)
    p.add_argument('--server', required=True)
    p.add_argument('--max-mib', type=int, default=8192, help='maximum total verification I/O per invocation')
    args = p.parse_args()
    try:
        result = inspect(args.offline_runtime_copy, args.server, args.max_mib)
    except (Refused, OSError, sqlite3.Error) as e:
        print(json.dumps(dict(error=str(e) if isinstance(e,Refused) else 'unsafe_unreadable_or_incompatible_snapshot')))
        sys.exit(2)
    print(json.dumps(result, indent=2))
    sys.exit(1 if result['unexaminedNonInventoryEntries'] or any(r['status']!='registered_matches' for r in result['records']) else 0)
