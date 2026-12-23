#!/usr/bin/env python3
"""Offline, non-replacing Local -> enrolled node handoff. No services or network are accessed."""
import argparse
import contextlib
import ctypes
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

MIGRATIONS = Path(__file__).resolve().parents[1] / "apps/api/drizzle"
LEDGER = "node_first_local_handoff_v1"
NOFOLLOW = os.O_NOFOLLOW
DIRECTORY = os.O_DIRECTORY
BUF = 1024 * 1024
LIMIT = 1_000_000


class Refused(ValueError):
    pass


def check(ok, why):
    if not ok:
        raise Refused(why)


def packed(obj):
    return json.dumps(obj, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode()


def digest(obj):
    return hashlib.sha256(packed(obj)).hexdigest()


def utc():
    return datetime.now(timezone.utc).isoformat()


def sha_file(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def canonical(path, existing=True):
    path = Path(path).absolute()
    check(path == path.resolve(strict=existing), "symlink or non-canonical path")
    return path


def private(path):
    s = path.stat()
    check(s.st_uid == os.geteuid() and not (s.st_mode & 0o077), "private operator-owned directory or file required")


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | NOFOLLOW | DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, obj):
    with open(path, "xb") as f:
        f.write(packed(obj) + b"\n")
        f.flush()
        os.fsync(f.fileno())


def read_json(path, limit=512*1024*1024):
    path = canonical(path)
    check(path.stat().st_nlink == 1 and path.stat().st_size <= limit, "unsafe or oversized manifest")
    return json.loads(path.read_bytes())


def separate(a, b):
    check(not (a == b or a in b.parents or b in a.parents), "source/output overlap")


def noreplace(old, new):
    # Directory replace is dangerous even when apparently empty. Linux-only, fail closed without support.
    fn = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    check(fn is not None, "renameat2(RENAME_NOREPLACE) unavailable")
    if fn(-100, os.fsencode(old), -100, os.fsencode(new), 1):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), str(new))
    fsync_dir(new.parent)


@contextlib.contextmanager
def output_dir(path, inputs):
    p = canonical(path, False)
    parent = canonical(p.parent)
    private(parent)
    for src in inputs:
        separate(canonical(src), p)
    check(not os.path.lexists(p), "output already exists (never replaced)")
    work = Path(tempfile.mkdtemp(prefix=".node-migration-incomplete-", dir=parent))
    try:
        yield work
        fsync_dir(work)
        noreplace(work, p)
    except BaseException:
        # Private, clearly unpublishable; preserve evidence rather than recursively deleting any input.
        print("Incomplete, not activated: " + str(work), file=sys.stderr)
        raise


def signature(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_nlink)


def mnt_id(fd):
    for line in Path("/proc/self/fdinfo/"+str(fd)).read_text().splitlines():
        if line.startswith("mnt_id:"):
            return int(line.split(":")[1])
    raise Refused("Linux mount identity unavailable")


def tree(root, target=None):
    """Pin directory/file descriptors; refuse links, special files, device crossings and concurrent writes."""
    root = canonical(root)
    if target is not None:
        target.mkdir(mode=0o700)
    result = {}
    rootfd = os.open(root, os.O_RDONLY | NOFOLLOW | DIRECTORY)
    try:
        dev = os.fstat(rootfd).st_dev
        mount = mnt_id(rootfd)

        def visit(fd, prefix, out):
            before = signature(os.fstat(fd))
            for name in sorted(os.listdir(fd)):
                rel = prefix + name
                check(len(result) < LIMIT and len(rel) <= 4096, "manifest limit exceeded")
                s = os.stat(name, dir_fd=fd, follow_symlinks=False)
                check(s.st_dev == dev, "nested filesystem refused: " + rel)
                if stat.S_ISDIR(s.st_mode):
                    child = os.open(name, os.O_RDONLY | NOFOLLOW | DIRECTORY, dir_fd=fd)
                    try:
                        check(mnt_id(child) == mount and signature(os.fstat(child)) == signature(s), "directory changed or nested mount")
                        if out is not None:
                            (out/name).mkdir(mode=0o700)
                        result[rel] = ["dir"]
                        visit(child, rel + "/", out/name if out is not None else None)
                    finally:
                        os.close(child)
                else:
                    check(stat.S_ISREG(s.st_mode) and s.st_nlink == 1, "link or special file refused: " + rel)
                    source = os.open(name, os.O_RDONLY | NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                    h = hashlib.sha256()
                    with os.fdopen(source, "rb") as f:
                        check(mnt_id(f.fileno()) == mount and signature(os.fstat(f.fileno())) == signature(s), "file changed or nested mount: " + rel)
                        executable = bool(s.st_mode & 0o111)
                        with (open(out/name, "xb") if out is not None else contextlib.nullcontext()) as dst:
                            while chunk := f.read(BUF):
                                h.update(chunk)
                                if dst is not None:
                                    dst.write(chunk)
                            if dst is not None:
                                dst.flush()
                                os.fchmod(dst.fileno(), 0o700 if executable else 0o600)
                                os.fsync(dst.fileno())
                        check(signature(os.fstat(f.fileno())) == signature(s), "file changed during read: " + rel)
                    result[rel] = ["file", s.st_size, h.hexdigest(), executable]
                check(signature(os.stat(name, dir_fd=fd, follow_symlinks=False)) == signature(s), "replaced entry: " + rel)
            check(signature(os.fstat(fd)) == before, "directory modified during scan")
            if out is not None:
                fsync_dir(out)

        visit(rootfd, "", target)
        check(signature(os.fstat(rootfd)) == signature(root.lstat()), "root replaced")
    finally:
        os.close(rootfd)
    return result


def sqlite(path):
    path = canonical(path)
    for ext in ("-wal", "-journal"):
        side = path.with_name(path.name + ext)
        check(not os.path.lexists(side) or side.lstat().st_size == 0, "non-empty SQLite journal/WAL; obtain a clean offline snapshot first")
    con = sqlite3.connect(path.as_uri() + "?immutable=1&mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only=ON")
    con.execute("PRAGMA trusted_schema=OFF")
    return con


def integrity(con):
    check(con.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "SQLite integrity_check failed")
    check(con.execute("PRAGMA foreign_key_check").fetchone() is None, "SQLite foreign_key_check failed")


def tables(con):
    return {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def uid(value):
    try:
        return str(uuid.UUID(value)) == value
    except (ValueError, AttributeError, TypeError):
        return False


def migration_specs():
    result = []
    for m in read_json(MIGRATIONS / "meta/_journal.json")["entries"]:
        sql = (MIGRATIONS / (m["tag"] + ".sql")).read_bytes()
        result.append((hashlib.sha256(sql).hexdigest(), m["when"], sql.decode()))
    return result


def inspect(state, origin):
    failures = []
    rows = []
    with contextlib.closing(sqlite(state / "mmsmanager.sqlite")) as db:
        integrity(db)
        ts = tables(db)
        check("local_servers" in ts, "not a Local MMSManager database")
        if LEDGER in ts:
            failures.append("previously handed-off database")
        if "__drizzle_migrations" not in ts or [tuple(r) for r in db.execute("SELECT hash,created_at FROM __drizzle_migrations ORDER BY created_at")] != [(h,w) for h,w,_ in migration_specs()]:
            failures.append("runtime schema differs from this build; export only, upgrade an offline copy first")
        if "local_servers" in ts:
            for r in db.execute("SELECT * FROM local_servers ORDER BY id"):
                d = dict(r)
                path = Path(d["directory"])
                if not uid(d["id"]) or not d["managed"] or d.get("removed_at") or d.get("registration_discarded_at") or path.parent != origin / "servers" or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}", path.name):
                    failures.append("unmanaged/external/retained/noncanonical local registration " + str(d["id"]))
                elif not (state/"servers"/path.name).is_dir():
                    failures.append("missing game directory " + str(d["id"]))
                if d.get("java_compatibility_override_hash"):
                    failures.append("manual Java compatibility override needs owner review: " + str(d["id"]))
                rows.append({"server_id":d["id"], "directory":path.name})
        names={r["directory"] for r in rows}
        games=state/"servers"
        if games.is_dir() and not games.is_symlink():
            for child in games.iterdir():
                if child.name==".mmsmanager-quarantine" and child.is_dir() and not child.is_symlink() and not any(child.iterdir()):
                    continue
                if child.name not in names:
                    failures.append("unregistered or quarantined content under servers; retain and review before handoff")
                    break
        # A non-empty inode-bound payload cannot be reattached by renaming paths in SQLite.
        # Orphan or partially written bytes also need a reviewed disposition.
        for directory in ("world-trash","server-import-staging"):
            p=state/directory
            if os.path.lexists(p):
                if p.is_symlink() or not p.is_dir():
                    failures.append("unsafe private store: "+directory)
                else:
                    # Do not follow input symlinks during preflight.
                    for current,dirs,files in os.walk(p,followlinks=False):
                        if files or any((Path(current)/d).is_symlink() for d in dirs):
                            failures.append("unresolved private store: "+directory)
                            break
        if "local_server_events" in ts:
            for r in rows:
                latest=db.execute("SELECT action FROM local_server_events WHERE server_id=? AND action IN ('server-software-replaced','server-software-rolled-back','server-software-recovery-required') ORDER BY occurred_at DESC,id DESC LIMIT 1",(r["server_id"],)).fetchone()
                if latest and latest[0]=="server-software-recovery-required":
                    failures.append("core rollback/recovery required: "+r["server_id"])
        rules = {
            "backup_deletions":"1",
            "schedule_proposals":"node='local'",
            "delegated_transfers":"node='local'",
            "server_install_operations":"status NOT IN ('completed','failed')",
            "server_zip_imports":"state NOT IN ('published','expired','failed')",
            "local_server_runtime":"status NOT IN ('stopped','crashed') OR process_pid IS NOT NULL",
            "local_server_backup_restores":"status NOT IN ('completed','rolled-back')",
            "local_server_world_operations":"status NOT IN ('completed','rolled-back')",
            "world_trash":"pending<>0 OR phase NOT IN ('restored','purged')",
            "local_server_removal_operations":"state NOT IN ('purged','unregistered')",
            "local_server_automation_jobs":"status='running'",
            "local_server_restart_jobs":"status='running'",
            "local_server_sessions":"ended_at IS NULL",
        }
        for t, w in rules.items():
            if t in ts and db.execute("SELECT 1 FROM "+t+" WHERE "+w+" LIMIT 1").fetchone():
                failures.append("requires legacy recovery or manual disposition: " + t)
        # Keep names, users and access rules private in the vault, never copy them to the agent.
        counted = ("server_access_grants","server_file_access","local_server_automation","local_server_restart_schedules","local_server_backups","local_server_properties_backups","world_trash","history_v2_bins","server_delegation")
        counts = {t:db.execute("SELECT COUNT(*) FROM "+t).fetchone()[0] for t in counted if t in ts}
    return {"registrations":rows, "counts":counts, "blockers":failures, "original_state":str(origin)}


def snapshot(state, vault, origin):
    state = canonical(state)
    info = inspect(state, origin)
    with output_dir(vault, [state]) as w:
        before = tree(state)
        size = sum(x[1] for x in before.values() if x[0]=="file")
        check(shutil.disk_usage(w).free >= size + 8*1024*1024, "insufficient space for snapshot")
        copied = tree(state, w/"state")
        check(before == copied == tree(w/"state") == tree(state), "snapshot/source manifest mismatch")
        with contextlib.closing(sqlite(w/"state/mmsmanager.sqlite")) as db:
            integrity(db)
        write_json(w/"manifest.json", before)
        write_json(w/"snapshot.json", {**info, "digest":digest(before), "version":1})
    return digest(before)


def vault_info(vault):
    vault=canonical(vault)
    private(vault)
    info=read_json(vault/"snapshot.json",4*1024*1024)
    entries=read_json(vault/"manifest.json")
    check(info["version"]==1 and info["digest"]==digest(entries) and entries==tree(vault/"state"),"snapshot has changed")
    result=inspect(vault/"state",Path(info["original_state"]))
    check(all(info[k]==v for k,v in result.items()),"snapshot inventory mismatch")
    return info,entries


def fresh_registry(path):
    con=sqlite3.connect(path)
    try:
        con.execute("PRAGMA trusted_schema=OFF")
        con.execute('CREATE TABLE __drizzle_migrations(id SERIAL PRIMARY KEY,hash text NOT NULL,created_at numeric)')
        for h,w,sql in migration_specs():
            con.executescript(sql.replace("--> statement-breakpoint","\n"))
            con.execute("INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)",(h,w))
            con.commit()
        integrity(con)
        con.execute("PRAGMA foreign_keys=ON")
        check(not con.execute("SELECT 1 FROM users LIMIT 1").fetchone(),"fresh registry unexpectedly contains users")
        return con
    except BaseException:
        con.close()
        raise


def fresh_node(db, node):
    check(uid(node),"invalid node UUID")
    row=db.execute("SELECT public_key,enrolled_at,revoked,servers_json FROM agent_nodes WHERE id=?",(node,)).fetchone()
    check(row and row[0] and row[1] and row[2]==0 and json.loads(row[3])==[], "require a newly enrolled, non-revoked, empty destination node")
    for t in ("remote_commands","remote_access_revisions","remote_access_grants","server_delegation_revision","server_delegation","retained_delegation","remote_data_owners","remote_access_fences","remote_panel_tickets"):
        if t in tables(db):
            check(not db.execute("SELECT 1 FROM "+t+" WHERE node=? LIMIT 1",(node,)).fetchone(), "node has previous control state: "+t)


def stage(vault, stage_dir, node, runtime, confirmed):
    vault=canonical(vault)
    info, manifest=vault_info(vault)
    check(confirmed==info["digest"], "supply independently saved snapshot digest")
    check(info["registrations"] and not info["blockers"], "no eligible Local handoff: "+str(info["blockers"]))
    runtime=Path(runtime)
    check(runtime.is_absolute() and ".." not in runtime.parts and runtime.name=="runtime","expected absolute destination ending in /runtime")
    data=vault/"state"
    with contextlib.closing(sqlite(data/"mmsmanager.sqlite")) as panel, output_dir(stage_dir,[vault]) as out:
        fresh_node(panel,node)
        rt=out/"runtime"
        rt.mkdir(mode=0o700)
        (rt/"servers").mkdir(mode=0o700)
        # Bind the unstarted supervisor to the intended transport identity.
        with contextlib.closing(sqlite3.connect(rt/"supervisor-lock.sqlite")) as owner:
            owner.execute("CREATE TABLE owner(node TEXT PRIMARY KEY)")
            owner.execute("INSERT INTO owner VALUES (?)",(node,))
            owner.commit()
        check(shutil.disk_usage(out).free>=sum(x[1] for n,x in manifest.items() if x[0]=="file" and n.split("/")[0] in {"servers","server-backups","properties-backups","server-file-recoveries"})+32*1024*1024,"insufficient stage space")
        ids={r["server_id"] for r in info["registrations"]}
        for r in info["registrations"]:
            sub="servers/"+r["directory"]
            seen=tree(data/sub,rt/sub)
            check(seen=={k[len(sub)+1:]:v for k,v in manifest.items() if k.startswith(sub+"/")},"game differs from vault")
        for group in ("server-backups","properties-backups","server-file-recoveries"):
            if not (data/group).exists():
                continue
            (rt/group).mkdir(mode=0o700)
            for child in (data/group).iterdir():
                check(child.name in ids and child.is_dir(),"orphan/non-registration backup store; needs review")
                seen=tree(child,rt/group/child.name)
                sub=group+"/"+child.name+"/"
                check(seen=={k[len(sub):]:v for k,v in manifest.items() if k.startswith(sub)},"backup differs from vault")
        for b in panel.execute("SELECT * FROM local_server_backups"):
            check(uid(b["server_id"]) and uid(b["id"]) and b["directory_name"]==b["id"],"invalid backup identity")
            base=rt/"server-backups"/b["server_id"]/b["id"]
            for name,key in (("manifest.json","manifest_sha256"),("snapshot.mmsbackup","archive_sha256")):
                check(sha_file(canonical(base/name))==b[key],"archive/manifest checksum disagrees with registry")
        for b in panel.execute("SELECT * FROM local_server_properties_backups"):
            name=b["file_name"]
            check(uid(b["server_id"]) and uid(b["id"]) and name==b["id"]+".properties","invalid properties backup identity")
            check(sha_file(canonical(rt/"properties-backups"/b["server_id"]/name))==b["sha256"],"properties backup checksum disagrees with registry")

        subdirs={r["server_id"]:r["directory"] for r in info["registrations"]}
        for b in panel.execute("SELECT * FROM local_server_file_trash WHERE restored_at IS NULL"):
            check(uid(b["server_id"]) and uid(b["id"]) and b["stored_name"]==b["id"],"invalid file trash identity")
            f=canonical(rt/"servers"/subdirs[b["server_id"]]/".mmsmanager"/"trash"/"file-manager"/b["stored_name"])
            check((b["kind"]=="file" and f.is_file()) or (b["kind"]=="folder" and f.is_dir()),"file trash type disagrees with ledger")
        for b in panel.execute("SELECT * FROM local_server_file_recoveries"):
            check(uid(b["server_id"]) and uid(b["id"]) and b["file_name"]==b["id"]+".bin","invalid text recovery identity")
            f=canonical(rt/"server-file-recoveries"/b["server_id"]/b["file_name"])
            check(f.stat().st_size==b["size_bytes"] and sha_file(f)==b["sha256"],"text recovery size/checksum disagrees with registry")

        # Never copy a panel DB to a game node. Initialize only the official agent-role Drizzle ledger.
        with contextlib.closing(fresh_registry(rt/"registry.sqlite")) as reg:
            transfer_tables=("local_servers","local_server_runtime","local_server_properties_backups","local_server_file_recoveries","local_server_file_trash","local_server_backups","server_backup_policies","local_server_automation","local_server_restart_schedules","local_server_automation_jobs","local_server_restart_jobs")
            for t in transfer_tables:
                src_cols=[r[1] for r in panel.execute("PRAGMA table_info("+t+")")]
                dst_cols=[r[1] for r in reg.execute("PRAGMA table_info("+t+")")]
                check(src_cols==dst_cols,"unexpected runtime schema: "+t)
                for record in panel.execute("SELECT * FROM "+t):
                    row=dict(record)
                    for key in ("actor_user_id","updated_by","created_by"):
                        if key in row:
                            row[key]=None  # Original authorship remains in the panel archive.
                    if t=="local_servers":
                        row["directory"]=str(runtime/"servers"/Path(row["directory"]).name)
                        row["java_path"]=None
                        row["java_selection_mode"]="auto"
                    if t=="local_server_automation":
                        row["backup_enabled"]=0
                    if t=="local_server_restart_schedules":
                        row["enabled"]=0
                    cols=",".join('"'+c+'"' for c in dst_cols)
                    reg.execute("INSERT INTO "+t+" ("+cols+") VALUES ("+",".join("?" for _ in dst_cols)+")",[row[c] for c in dst_cols])
            # Preserve stricter operator quota/limits instead of substituting permissive node defaults.
            for t in ("file_limit_settings","backup_settings"):
                for r in panel.execute("SELECT * FROM "+t):
                    reg.execute("INSERT OR REPLACE INTO "+t+" VALUES ("+",".join("?" for _ in r)+")",tuple(r))
            reg.commit()
            integrity(reg)
            check(not reg.execute("SELECT 1 FROM users LIMIT 1").fetchone(),"unexpected panel credentials on node")
        for name in ("registry.sqlite","supervisor-lock.sqlite"):
            with open(rt/name,"rb") as f:
                os.fchmod(f.fileno(),0o600)
                os.fsync(f.fileno())
        fsync_dir(rt/"servers"); fsync_dir(rt)
        node_manifest=tree(rt)
        meta={"version":1,"node":node,"runtime":str(runtime),"snapshot_digest":confirmed,"runtime_digest":digest(node_manifest),
              "ids":sorted(ids),"policy":"permissions-denied-schedules-disabled-java-auto"}
        write_json(out/"manifest.json",node_manifest)
        write_json(out/"stage.json",meta)
    return digest(meta)


def stage_info(path, confirmed):
    path=canonical(path)
    private(path)
    meta=read_json(path/"stage.json",4*1024*1024)
    check(confirmed==digest(meta) and meta["version"]==1 and uid(meta["node"]) and meta["policy"]=="permissions-denied-schedules-disabled-java-auto","invalid staged handoff or wrong confirmation")
    check(Path(meta["runtime"]).is_absolute() and Path(meta["runtime"]).name=="runtime" and ".." not in Path(meta["runtime"]).parts,"unsafe staged target")
    files=read_json(path/"manifest.json")
    check(tree(path/"runtime")==files and digest(files)==meta["runtime_digest"], "staged payload modified")
    return meta,files


def confirm_identity(target, node):
    parent=canonical(target.parent)
    private(parent)
    with contextlib.closing(sqlite(parent/"identity.sqlite")) as db:
        row=db.execute("SELECT node FROM identity WHERE id=1").fetchone()
        check(row and row[0]==node,"wrong destination agent identity")


def publish(staged, confirmed):
    staged=canonical(staged)
    meta,files=stage_info(staged,confirmed)
    target=canonical(meta["runtime"],False)
    confirm_identity(target,meta["node"])
    private(target.parent)
    separate(staged,target)
    check(not os.path.lexists(target),"existing agent runtime (including empty or previously used) is never replaced")
    # Build on the target filesystem, verify a second independent read, then publish no-replace.
    holder=Path(tempfile.mkdtemp(prefix=".node-runtime-incomplete-",dir=target.parent))
    try:
        check(shutil.disk_usage(holder).free>=sum(x[1] for x in files.values() if x[0]=="file")+8*1024*1024,"insufficient publish space")
        check(tree(staged/"runtime",holder/"runtime")==files==tree(holder/"runtime"),"published payload mismatch")
        confirm_identity(target,meta["node"])
        noreplace(holder/"runtime",target)
        holder.rmdir()
    except BaseException:
        print("Check incomplete target staging: "+str(holder),file=sys.stderr)
        raise
    return meta["runtime_digest"]


def receipt(staged, confirmed, receipt_dir):
    staged=canonical(staged)
    meta,files=stage_info(staged,confirmed)
    target=canonical(meta["runtime"])
    confirm_identity(target,meta["node"])
    check(tree(target)==files,"destination has changed; verify immediately after publish, before starting supervisor")
    with output_dir(receipt_dir,[target,staged]) as out:
        r={**meta,"stage_digest":confirmed,"verified":utc()}
        write_json(out/"receipt.json",r)
    return digest(r)


def activate(vault, receipt_dir, controller, confirmed, offline_source):
    vault=canonical(vault)
    receipt_dir=canonical(receipt_dir)
    info,entries=vault_info(vault)
    offline_source=canonical(offline_source)
    separate(offline_source,vault)
    check(tree(offline_source)==entries,"authoritative stopped source changed since snapshot; do not activate or start either new service")
    r=read_json(receipt_dir/"receipt.json",4*1024*1024)
    check(confirmed==digest(r) and r["snapshot_digest"]==info["digest"],"receipt/snapshot pin mismatch")
    meta={k:v for k,v in r.items() if k not in ("stage_digest","verified")}
    check(digest(meta)==r["stage_digest"] and meta["version"]==1 and uid(r["node"]) and r["policy"]=="permissions-denied-schedules-disabled-java-auto","unrecognized handoff policy")
    check(not info["blockers"] and sorted(x["server_id"] for x in info["registrations"])==r["ids"] and r["ids"],"Local inventory changed or ineligible")
    with output_dir(controller,[vault,receipt_dir,offline_source]) as out:
        # Keep every original DB row. Preserve non-game controller credentials/config/history.
        # Full game archives and original DB remain separately in the verified, immutable operator vault.
        for child in (vault/"state").iterdir():
            if child.name in ("servers","imports","server-backups","properties-backups","server-file-recoveries","world-trash","server-import-staging","server-logs"):
                continue
            sub=child.name+"/"
            if child.is_dir():
                copied=tree(child,out/child.name)
                check(copied=={k[len(sub):]:v for k,v in entries.items() if k.startswith(sub)},"controller directory copy mismatch")
            else:
                check(child.is_file() and child.lstat().st_nlink==1,"unsafe controller entry")
                with open(child,"rb") as src, open(out/child.name,"xb") as dst:
                    shutil.copyfileobj(src,dst,BUF)
                    dst.flush(); os.fsync(dst.fileno())
                check(sha_file(out/child.name)==entries[child.name][2],"controller file copy mismatch")
        p=out/"mmsmanager.sqlite"
        with contextlib.closing(sqlite3.connect(p)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            fresh_node(db,r["node"])
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE "+LEDGER+"(server_id TEXT PRIMARY KEY REFERENCES local_servers(id),destination_node TEXT NOT NULL,snapshot_digest TEXT NOT NULL,completed_at TEXT NOT NULL)")
            db.executemany("INSERT INTO "+LEDGER+" VALUES(?,?,?,?)",[(s,r["node"],r["snapshot_digest"],utc()) for s in r["ids"]])
            db.commit()
            integrity(db)
        with open(p,"rb") as f:
            os.fsync(f.fileno())
        check(tree(offline_source)==entries,"authoritative source changed before activation")
    return confirmed


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    subs=parser.add_subparsers(dest="action",required=True)
    for action, args in (
        ("plan",("state",)),("snapshot",("state","vault")),("verify-snapshot",("vault",)),
        ("stage",("vault","staging","node","runtime","digest")),("publish",("staging","digest")),
        ("receipt",("staging","digest","receipt")),("activate",("vault","receipt","controller","digest"))):
        p=subs.add_parser(action)
        for arg in args:
            p.add_argument(arg)
        if action in ("plan","snapshot"):
            p.add_argument("--original-state",help="original absolute state path, if using a cold copy")
        if action in ("snapshot","publish","receipt","activate"):
            p.add_argument("--confirm-offline",action="store_true",required=True,help="I stopped all writers and disabled restart; inputs are offline copies")
        if action=="activate":
            p.add_argument("--offline-source",required=True,help="authoritative, quiescent legacy state directory must still match snapshot")
            p.add_argument("--accept-deny-grants-and-pause-schedules",action="store_true",required=True)
    a=parser.parse_args()
    os.umask(0o077)
    if a.action in ("plan","snapshot"):
        s=canonical(a.state)
        origin=Path(a.original_state) if a.original_state else s
        check(origin.is_absolute() and ".." not in origin.parts,"invalid original state path")
        if a.action=="plan":
            print(json.dumps(inspect(s,origin),indent=2,ensure_ascii=False))
        else:
            print("snapshot digest:",snapshot(s,a.vault,origin))
    elif a.action=="verify-snapshot":
        print("verified snapshot:",vault_info(a.vault)[0]["digest"])
    elif a.action=="stage":
        print("stage digest:",stage(a.vault,a.staging,a.node,a.runtime,a.digest))
    elif a.action=="publish":
        print("verified private runtime:",publish(a.staging,a.digest))
    elif a.action=="receipt":
        print("receipt digest:",receipt(a.staging,a.digest,a.receipt))
    elif a.action=="activate":
        print("new controller directory prepared, no services started:",activate(a.vault,a.receipt,a.controller,a.digest,a.offline_source))


if __name__=="__main__":
    try:
        main()
    except (OSError,ValueError,sqlite3.Error,KeyError) as e:
        sys.exit("REFUSED: "+str(e))
