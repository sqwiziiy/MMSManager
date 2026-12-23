"""Filesystem/service lifecycle. Never run candidate code, SQLite, or a package manager as root."""
import contextlib
import hashlib
import json
import os
import shutil
import stat
import subprocess as sp
import tempfile
import uuid
from pathlib import Path

import artifact as a
from host import LEGACY_IMPORT_ENV, NAME, PYTHON, UNIT, configuration, environment, free_port

UNIT_BYTES = (a.HERE / UNIT).read_bytes()
# Exact alpha.3 managed unit. Existing installs retain their verified unit/settings,
# not arbitrary custom drop-ins. The new archive pins the role at its entry point.
ALPHA3_UNIT_SHA256 = "92830b1ebcbed4ee1b01b923ca74782be13e7cbc46a7dc11aa83c3ae879d8af0"
STATE_HELPER = (a.HERE / "state_copy.py").read_text()


def exists(p):
    return os.path.lexists(p)


def marker(host):
    p = host.cfg / "installation.json"
    if not exists(host.cfg):
        return None
    host.secure_dir(host.cfg)
    a.require(exists(p), "unmanaged or interrupted configuration directory; refusing adoption")
    m = a.archive.strict_json(a.trusted(p, 1 << 20))
    a.require(m.get("format") == 1 and m.get("name") == NAME and
              len(m.get("identity", [])) == 2 and all(type(i) is int and i > 0 for i in m["identity"]) and
              isinstance(m.get("releases"), dict) and (m.get("last") is None or a.HEX.fullmatch(m["last"])),
              "invalid local installation receipt")
    return m


def write_marker(host, m):
    a.atomic(host.cfg / "installation.json", a.wire(m), 0o600)


def current(host, m):
    p = host.opt / "current"
    if not exists(p):
        return None
    a.require(p.is_symlink() and m and m["last"] and os.readlink(p) == "releases/" + m["last"], "unexpected current release pointer")
    return m["last"]


def owned_state(host, identity, create=False):
    if not exists(host.data):
        a.require(create, "managed state directory is missing; refusing to create an empty replacement")
        host.data.mkdir(mode=0o700)
        os.chown(host.data, identity[0], identity[1])  # only this exact newly-created directory
    st = host.data.lstat()
    a.require(stat.S_ISDIR(st.st_mode) and not st.st_mode & 0o077 and (st.st_uid, st.st_gid) == tuple(identity),
              "state is not a private real directory owned by the service account; not changing its permissions")


def checked_release(host, m, digest):
    a.require(a.HEX.fullmatch(digest) and digest in m["releases"], "unknown installed release")
    p = host.opt / "releases" / digest
    a.require(a.archive.tree_digest(p) == m["releases"][digest], "managed application files changed; manual inspection required")
    return p


def check_layout(host, m, active):
    if m is None:
        a.require(not any(exists(p) for p in (host.opt, host.data, host.unit)) and active == "absent" and host.account() is None,
                  "existing app, account, unit or state is not owned by this installer; no automatic adoption")
        return
    a.require(host.account() == tuple(m["identity"]), "service identity changed")
    owned_state(host, m["identity"])
    env = environment(m["config"])
    old_env = env + LEGACY_IMPORT_ENV
    a.require(a.trusted(host.cfg / "panel.env", 8192) in (env, old_env), "managed environment differs; refusing overwrite")
    if exists(host.opt):
        host.secure_dir(host.opt); host.secure_dir(host.opt / "releases")
        a.require({p.name for p in host.opt.iterdir()} <= {"releases", "current"} and
                  {p.name for p in (host.opt / "releases").iterdir()} == set(m["releases"]), "unknown/partial files in the release directory")
    else:
        a.require(not m["releases"], "installed release directory is missing")
    cur = current(host, m)
    if cur is not None:
        a.require(active != "absent" and (unit := a.trusted(host.unit, 8192)) and
                  (unit == UNIT_BYTES or hashlib.sha256(unit).hexdigest() == ALPHA3_UNIT_SHA256), "missing or locally modified panel unit; inspect manually")
    else:
        a.require(active == "absent" and not exists(host.unit) and not m["releases"], "partial installation; manual inspection needed")


@contextlib.contextmanager
def maintenance(host, identity):
    path = host.cfg / "maintenance"
    a.require(not exists(path), "interrupted maintenance: inspect receipt, unit, data and current release before manually removing maintenance")
    a.atomic(path, b"panelctl maintenance\n", 0o600)
    try:
        a.require(host.state() in ("inactive", "failed", "absent"), "stop games/jobs and the panel service before maintenance; no signals sent")
        host.no_processes(identity[0])
    except BaseException:
        path.unlink(); a.sync(path.parent)
        raise
    try:
        yield
    except BaseException:
        # Keep the boot/start fence on ambiguous transaction failures. It may safely be cleared
        # only after the operator verifies files, receipt and any actual SQLite/data backup.
        raise
    else:
        path.unlink(); a.sync(path.parent)


def point(host, sha):
    p = host.opt / ("new-" + uuid.uuid4().hex)
    try:
        p.symlink_to("releases/" + sha)
        os.replace(p, host.opt / "current")
        a.sync(host.opt)
    finally:
        p.unlink(missing_ok=True)


def state_check(host, identity, ledger, snapshot):
    r = host.service([PYTHON, "-I", "-c", STATE_HELPER, str(host.data), "backup" if snapshot else "check"],
                     identity, input=a.wire(ledger), capture_output=True)
    # Return only machine-generated non-secret result, never print candidate output.
    return r.stdout.decode("ascii").strip()


def candidate_check(host, identity, target, cfg):
    host.service(a.probe_args(host.node, cfg["origin"]), identity, cwd=target / "apps/api", capture_output=True)

def guard_controller_state(host, identity, target):
    # Reuse the same ownership/disposition checks as the API before switching
    # the release pointer. Stopped service + private data; never import a game,
    # migrate a DB or open candidate code as root. The path is not a secret.
    db_path = host.data / "mmsmanager.sqlite"
    if not exists(db_path):
        return
    code = ("import Database from 'better-sqlite3';"
            "import {assertPanelActivation} from './dist/deployment-preflight.js';"
            "const db=new Database(process.argv[1],{readonly:true,fileMustExist:true});"
            "try{db.pragma('trusted_schema=OFF');db.pragma('query_only=ON');assertPanelActivation(db,'controller')}finally{db.close()}")
    try:
        host.service([host.node, "--no-global-search-paths", "--input-type=module", "-e", code, str(db_path)],
                     identity, cwd=target / "apps/api", capture_output=True)
    except sp.CalledProcessError as e:
        raise ValueError("state is not verified for controller activation; retain the old release. "
                         "Check the offline node migration and local operation inventory; "
                         "the installer will not detach servers or reset the database.") from e


def perform(host, action, artifact=None, sha=None, port=None, origin=None):
    """Call under an operator lock for any mutation. `preflight` and `status` do not write."""
    active = host.state()
    m = marker(host)
    check_layout(host, m, active)
    cur = current(host, m)
    cfg = m["config"] if m else configuration(4174 if port is None else port, origin)
    if action == "bootstrap-location":
        a.require(cur, "no managed panel installation; consult the actual panel startup log for its setup path")
        print(host.data / "bootstrap-token")  # location only; never open/log its contents
        return
    if action == "status":
        print(f"service={active}; release={cur or 'not installed'}; origin={cfg['origin']}; maintenance={exists(host.cfg / 'maintenance')}")
        return
    def proposed():
        p = cfg["port"] if port is None else port
        previous = cfg["origin"]
        auto = previous == f"http://127.0.0.1:{cfg['port']}"
        return configuration(p, origin if origin is not None else (None if auto else previous))
    if action == "preflight":
        change = proposed()
        if active != "active" or change["port"] != cfg["port"]:
            free_port(change["port"])
        print("Host, installation paths and service checked; no changes. No Java is needed on the controller.")
        return
    a.require(not exists(host.cfg / "maintenance"), "interrupted maintenance: inspect before retrying")
    if action in ("update", "reconfigure", "uninstall"):
        a.require(cur, "no active installation; use install")
    if action != "install" or sha != cur or not cur:
        a.require(active != "active", "stop all local games/jobs then stop the panel explicitly before maintenance")
    if action in ("uninstall", "reconfigure"):
        identity = tuple(m["identity"])
        installed = checked_release(host, m, cur)
        if action == "reconfigure":
            c = proposed()
            free_port(c["port"])
            candidate_check(host, identity, installed, c)
        with maintenance(host, identity):
            if action == "reconfigure":
                # Reconfiguring only port/origin must not change an alpha.3
                # operator's existing import policy before a reviewed handoff.
                config_path = host.cfg / "panel.env"
                prior = a.trusted(config_path, 8192)
                env = environment(c) + (LEGACY_IMPORT_ENV if prior.endswith(LEGACY_IMPORT_ENV) else b"")
                a.atomic(config_path, env, 0o600)
                m["config"] = c
            else:
                release_dirs = [checked_release(host, m, digest) for digest in m["releases"]]
                prefix = str(host.opt) + "/"
                a.require(not any(fields[4] == str(host.opt) or fields[4].startswith(prefix) for line in Path("/proc/self/mountinfo").read_text().splitlines() if len(fields := line.split()) > 4),
                          "a mounted directory is present under application files")
                host.system("disable", UNIT)
                host.unit.unlink(); a.sync(host.units)
                host.system("daemon-reload")
                (host.opt / "current").unlink()
                for p in release_dirs:
                    shutil.rmtree(p)  # root-owned verified release tree, never state/agent files
                (host.opt / "releases").rmdir(); host.opt.rmdir()
                m["releases"] = {}
            write_marker(host, m)
        print("Reconfigured. Start the unit explicitly." if action == "reconfigure" else
              "Panel unit/application removed. State, worlds, backups, account, settings and compatibility receipt retained.")
        return
    a.require(action in ("install", "update") and artifact and a.HEX.fullmatch(sha or ""), "artifact and its independent trusted SHA-256 are required")
    if m and action == "install":
        a.require((port is None or cfg["port"] == port) and (origin is None or cfg["origin"] == origin), "existing config retained; use reconfigure explicitly")
    if cur and action == "install":
        a.require(sha == cur, "a different release is installed; use update")
    if active != "active":
        free_port(cfg["port"])
    # Private staging under an existing root-owned parent. No host configuration has changed
    # when a digest, archive, architecture, migration ledger or native module is rejected.
    with tempfile.TemporaryDirectory(prefix=".mms-panel-", dir=host.opt.parent) as tmp:
        stage = Path(tmp) / "candidate"; stage.mkdir(mode=0o755)
        ledgers = a.verify_unpack(artifact, sha, stage)
        fingerprint = a.archive.tree_digest(stage)
        if m and m["last"]:
            a.require(ledgers == m["ledger"], "candidate changes migration history; no unattended migration/downgrade, use reviewed manual procedure")
        if cur == sha:
            checked_release(host, m, cur)
            print("Already installed: verified identical candidate, files and configuration; service untouched.")
            return
        if not m:
            identity = host.account(create=True)
            host.cfg.mkdir(mode=0o700)
            owned_state(host, identity, create=True)
            m = {"name": NAME, "format": 1, "identity": list(identity), "config": cfg, "last": None, "releases": {}, "ledger": None}
            a.atomic(host.cfg/"panel.env", environment(cfg), 0o600); write_marker(host, m)
        identity = tuple(m["identity"])
        Path(tmp).chmod(0o755)  # verified public application only, traversable for non-root preactivation
        candidate_check(host, identity, stage, cfg)
        if exists(host.data / "mmsmanager.sqlite"):
            state_check(host, identity, ledgers, snapshot=False)
            guard_controller_state(host, identity, stage)
        with maintenance(host, identity):
            if cur:
                checked_release(host, m, cur)
            # No code from the candidate reads production state as root. The helper uses a RO
            # connection and SQLite backup API incl. committed WAL, not a byte copy of a live DB.
            snapshot = state_check(host, identity, ledgers, snapshot=bool(m["last"]))
            guard_controller_state(host, identity, stage)
            if not exists(host.opt):
                host.opt.mkdir(mode=0o755); (host.opt/"releases").mkdir(mode=0o755)
            dest = host.opt / "releases" / sha
            if sha in m["releases"]:
                checked_release(host, m, sha)
            else:
                a.require(not exists(dest), "unrecognized release already exists")
                stage.rename(dest); a.sync(dest.parent)
                m["releases"][sha] = fingerprint
            if cur is None:
                a.require(not exists(host.unit), "refusing to overwrite an existing unit file")
                a.atomic(host.unit, UNIT_BYTES)
                host.system("daemon-reload")
                a.require(host.state() in ("inactive", "failed"), "installed unit is not the expected inactive unit")
                host.system("enable", UNIT)
            point(host, sha)
            m.update(last=sha, ledger=ledgers)
            write_marker(host, m)
        print(f"Selected {sha}. State check: {snapshot}. Unit enabled; start explicitly with systemctl start {UNIT}.")
