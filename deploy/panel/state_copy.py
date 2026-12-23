"""Called only in a dropped-privilege child. A stopped maintenance window is required."""
import json
import os
import sqlite3
import stat
import sys
import tempfile
from pathlib import Path


def check(value, error):
    if not value:
        raise ValueError(error)


def private_path(p, directory=False):
    st = p.lstat()
    check(st.st_uid == os.geteuid() and not st.st_mode & 0o077 and
          (stat.S_ISDIR(st.st_mode) if directory else (stat.S_ISREG(st.st_mode) and st.st_nlink == 1)),
          "unexpected ownership, mode, link or file type in panel state")


def protect(directory, ledgers, snapshot):
    os.umask(0o077)
    private_path(directory, True)
    for name in ("servers", "imports"):
        p = directory / name
        if not os.path.lexists(p):
            continue  # controller has no game or imports directory
        private_path(p, True)
        check(os.access(p, os.R_OK | os.W_OK | os.X_OK), "service cannot access managed games/import root")
    path = directory / "mmsmanager.sqlite"
    for suffix in ("", "-wal", "-shm", "-journal"):
        p = directory / (path.name + suffix)
        if os.path.lexists(p):
            private_path(p)
    if not path.exists():
        check(not snapshot, "existing installation database is missing; refusing empty state or automatic adoption")
        check(not any(os.path.lexists(directory / (path.name + s)) for s in ("-wal", "-shm", "-journal")), "orphan SQLite sidecars; inspect offline")
        return None
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2) as source:
        source.execute("PRAGMA trusted_schema = OFF")
        source.execute("PRAGMA query_only = ON")
        for table in ("__drizzle_migrations", "__mms_panel_migrations"):
            seen = source.execute("SELECT hash,created_at FROM " + table + " ORDER BY created_at LIMIT 1025").fetchall()
            check([list(row) for row in seen] == ledgers[table], "unrecognized, partial or changed SQLite migration ledger; perform a reviewed manual migration")
        check(source.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "source SQLite failed integrity_check")
        if not snapshot:
            return None
        folder = directory / "installer-snapshots"
        folder.mkdir(mode=0o700, exist_ok=True); private_path(folder, True)
        with tempfile.NamedTemporaryFile(prefix=".incomplete-", dir=folder) as temp:
            with sqlite3.connect(temp.name) as target:
                source.backup(target)
                target.commit()
                check(target.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "snapshot failed integrity_check")
            os.fsync(temp.fileno())
            output = folder / ("panel-" + Path(temp.name).name.removeprefix(".incomplete-") + ".sqlite")
            os.link(temp.name, output)
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return output.name


if __name__ == "__main__":
    try:
        print(protect(Path(sys.argv[1]), json.load(sys.stdin), sys.argv[2] == "backup") or "no-snapshot")
    except (OSError, ValueError, sqlite3.Error) as e:
        sys.exit("state verification refused: " + str(e))
