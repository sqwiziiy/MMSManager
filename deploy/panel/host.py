"""Small systemd/Linux boundary. Tests substitute this class, never CLI flags or environment variables."""
import contextlib
import fcntl
import grp
import os
import platform
import pwd
import re
import socket
import stat
import subprocess as sp
from pathlib import Path
from urllib.parse import urlsplit

import artifact as a

NAME = "mmsmanager-panel"
UNIT = NAME + ".service"
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C", "SYSTEMD_PAGER": "cat", "SYSTEMD_COLORS": "0"}
NODE = "/usr/bin/node"
PYTHON = "/usr/bin/python3"


def configuration(port, origin):
    a.require(type(port) is int and 1024 <= port <= 65535, "port must be 1024–65535")
    origin = origin or f"http://127.0.0.1:{port}"
    u = urlsplit(origin)
    a.require(re.fullmatch(r"https?://(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[::1\])(?::[1-9][0-9]{0,4})?", origin) and
              u.port not in (0, 80 if u.scheme == "http" else 443) and
              (u.scheme == "https" or u.hostname in ("localhost", "127.0.0.1", "::1")) and
              ".." not in u.netloc and not any(l.startswith("-") or l.endswith("-") for l in u.hostname.split(".")),
              "use an exact canonical HTTPS origin (HTTP allowed only on loopback), without credentials, path or default port")
    return {"port": port, "origin": origin}


LEGACY_IMPORT_ENV = f"MMSMANAGER_IMPORT_ROOTS=/var/lib/{NAME}/servers:/var/lib/{NAME}/imports\n".encode()


def environment(cfg):
    origin, port = cfg["origin"], cfg["port"]
    a.require(configuration(port, origin) == cfg, "invalid saved configuration")
    return (f"MMSMANAGER_SERVE_WEB=true\nMMSMANAGER_WEB_ORIGIN={origin}\n"
            f"MMSMANAGER_COOKIE_SECURE={'true' if origin.startswith('https:') else 'false'}\n"
            f"MMSMANAGER_API_PORT={port}\nMMSMANAGER_DATA_DIR=/var/lib/{NAME}\n").encode()


def free_port(port):
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", port))
    except OSError as e:
        raise ValueError(f"loopback port {port} is not available; no existing listener will be replaced") from e


def system_executable(path, boundary=Path("/"), owner=0):
    """Check all traversed directories *including* intermediate symlink targets.
    A root-owned symlink into a writable SDK checkout is not a trusted system Node."""
    boundary = Path(boundary)
    pending = list(Path(path).relative_to(boundary).parts)
    here, links = boundary, 0
    while pending:
        part = pending.pop(0)
        if part == "..":
            a.require(here != boundary, "system executable link leaves trusted root")
            here = here.parent
            continue
        p = here / part
        try:
            st = p.lstat()
        except FileNotFoundError as e:
            raise ValueError("missing required system executable: " + str(path)) from e
        a.require(st.st_uid == owner, "system executable or parent is not trusted: " + str(p))
        if stat.S_ISLNK(st.st_mode):
            links += 1
            a.require(links <= 40, "too many executable path links")
            target = Path(os.readlink(p))
            if target.is_absolute():
                here = boundary
                parts = target.relative_to("/").parts
            else:
                parts = target.parts
            pending = [*parts, *pending]
        else:
            a.require(not st.st_mode & 0o022 and (stat.S_ISDIR(st.st_mode) if pending else stat.S_ISREG(st.st_mode)),
                      "unsafe system executable or parent: " + str(p))
            here = p
    a.require(here.is_file() and os.access(here, os.X_OK), "system path is not executable: " + str(path))
    return here


class Host:
    def __init__(self):
        self.base = Path("/")
        self.node = NODE
        self.set_paths()

    def set_paths(self):
        self.cfg = self.base / "etc" / NAME
        self.opt = self.base / "opt" / NAME
        self.data = self.base / "var/lib" / NAME
        self.units = self.base / "etc/systemd/system"
        self.unit = self.units / UNIT
        self.run = self.base / "run"

    def secure_dir(self, path):
        st = path.lstat()
        a.require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and not st.st_mode & 0o022,
                  "missing or unsafe system directory: " + str(path))

    def preflight(self):
        a.require(platform.system() == "Linux" and platform.machine() in ("x86_64", "aarch64"), "Linux x86_64/aarch64 required")
        libc, version = platform.libc_ver()
        a.require(libc == "glibc" and tuple(map(int, version.split(".")[:2])) >= (2, 34), "glibc >=2.34 required")
        for p in (NODE, PYTHON, "/usr/bin/systemctl", "/usr/sbin/useradd", "/usr/sbin/nologin"):
            system_executable(p)
        # Node is third-party runtime software: even its version probe never needs root.
        nobody = pwd.getpwnam("nobody")
        a.require(nobody.pw_uid != 0 and nobody.pw_gid != 0, "system nobody identity required for unprivileged prerequisite check")
        a.require(sp.check_output([NODE, "--version"], env=ENV, text=True, timeout=5, cwd="/", user=nobody.pw_uid,
                                  group=nobody.pw_gid, extra_groups=[]).strip().startswith("v24."), "Node.js 24 required at /usr/bin/node")
        a.require(Path("/run/systemd/system").is_dir(), "a booted systemd host is required")
        for p in (self.base, self.base/"etc", self.base/"opt", self.base/"var", self.data.parent,
                  self.units.parent, self.units, self.run):
            self.secure_dir(p)

    @contextlib.contextmanager
    def lock(self):
        path = self.run / (NAME + ".install-lock")
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            st = os.fstat(fd)
            a.require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and st.st_nlink == 1 and not st.st_mode & 0o077, "unsafe installer lock")
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)

    def state(self):
        r = sp.run(["/usr/bin/systemctl", "show", UNIT, "--property=ActiveState,LoadState,FragmentPath,DropInPaths"],
                   env=ENV, capture_output=True, text=True, timeout=10)
        d = dict(line.split("=", 1) for line in r.stdout.splitlines() if "=" in line)
        if d.get("LoadState") == "not-found" and d.get("ActiveState") == "inactive" and r.returncode in (0, 4):
            return "absent"
        a.require(r.returncode == 0 and d.get("LoadState") == "loaded" and d.get("FragmentPath") == str(self.unit) and
                  d.get("DropInPaths") == "" and d.get("ActiveState") in ("failed", "active", "inactive"),
                  "unmanaged/overridden unit, service changing or status unavailable; inspect systemctl cat/status")
        return d["ActiveState"]

    def system(self, *args):
        sp.run(["/usr/bin/systemctl", *args], env=ENV, timeout=60, check=True)

    def account(self, create=False):
        try:
            p = pwd.getpwnam(NAME)
        except KeyError:
            if not create:
                return None
            sp.run(["/usr/sbin/useradd", "--system", "--user-group", "--no-create-home", "--no-log-init",
                    "--home-dir", str(self.data), "--shell", "/usr/sbin/nologin", NAME], env=ENV, check=True, timeout=20)
            p = pwd.getpwnam(NAME)
        a.require(p.pw_uid != 0 and p.pw_gid != 0 and grp.getgrgid(p.pw_gid).gr_name == NAME and
                  p.pw_dir == str(self.data) and p.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin") and
                  not any(NAME in g.gr_mem and g.gr_gid != p.pw_gid for g in grp.getgrall()), "service account has unexpected privileges or home")
        return (p.pw_uid, p.pw_gid)

    def service(self, args, identity, **kw):
        return sp.run(args, cwd=kw.pop("cwd", "/"), env={**ENV, "HOME": str(self.data)}, user=identity[0],
                      group=identity[1], extra_groups=[], umask=0o077, check=True, timeout=180, **kw)

    def no_processes(self, uid):
        for p in Path("/proc").iterdir():
            if p.name.isdigit():
                try:
                    row = next(s for s in (p / "status").read_text().splitlines() if s.startswith("Uid:"))
                except (FileNotFoundError, ProcessLookupError):
                    continue
                a.require(uid not in map(int, row.split()[1:]), "a process of the panel account is still running; inspect it, no signals sent")
