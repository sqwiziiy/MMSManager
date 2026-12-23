#!/usr/bin/env python3
"""Build a native panel archive from a trusted source checkout. Never downloads release artifacts."""
import argparse
import gzip
import hashlib
import io
import os
import platform
import re
import shutil
import stat
import subprocess as sp
import sys
import tarfile
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import artifact as a


def build(out):
    a.require(os.geteuid() != 0, "do not run the build or pnpm as root")
    a.require(platform.system() == "Linux" and platform.machine() in ("x86_64", "aarch64"), "native Linux x86_64/aarch64 build required")
    libc, ver = platform.libc_ver()
    a.require(libc == "glibc" and tuple(map(int, ver.split(".")[:2])) >= (2, 34), "glibc >=2.34 required")
    a.require(not out.exists() and not out.is_symlink() and out.parent.is_dir(), "choose a new archive in an existing output directory")
    node, pnpm = shutil.which("node"), shutil.which("pnpm")
    a.require(node and pnpm, "install Node.js 24 and pnpm >=10.26 as a normal user")
    a.require(sp.check_output([node, "--version"], text=True).strip().startswith("v24."), "use Node.js 24 for build and runtime")
    v = sp.check_output([pnpm, "--version"], text=True).strip()
    a.require(re.fullmatch(r"\d+\.\d+\.\d+", v) and tuple(map(int, v.split("."))) >= (10, 26, 0), "need pnpm >=10.26")
    # Fresh output prevents stale orphaned JS/assets left by tsc from entering a release.
    for rel in ("apps/api/dist", "apps/web/dist", "packages/shared/dist"):
        dest = a.REPO / rel
        a.require(not dest.is_symlink() and (not dest.exists() or dest.is_dir()), "invalid build directory: " + rel)
        if dest.exists():
            shutil.rmtree(dest)
    for args in (["install", "--frozen-lockfile"], ["--filter", "@mmsmanager/shared", "build"],
                 ["--parallel", "--filter", "@minepanel/api", "--filter", "@minepanel/web", "build"]):
        sp.run([pnpm, *args], cwd=a.REPO, check=True)
    sp.run([node, "-e", "new(require('better-sqlite3'))(':memory:').close();require('@node-rs/argon2');require('sharp');"], cwd=a.REPO / "apps/api", check=True)
    pack = a.load_agent_tool("package.py")
    entries = pack.closure("controller")  # compiled API, both migration ledgers, native dependencies, shared, notices
    # Stable path for existing reviewed systemd units. No game or transport
    # daemon in this archive, including when both packages live on one host.
    # Pin the actual server module, not a bypassable wrapper around an unpinned main.
    entries[a.ENTRY] = a.CONTROLLER_ENTRY + entries[a.ENTRY].read_bytes()
    web = a.REPO / "apps/web/dist"
    a.require((web / "index.html").is_file(), "missing compiled WebUI")
    for p in web.rglob("*"):
        a.require(not p.is_symlink(), "symlink in built WebUI")
        if not p.is_dir():
            a.require(stat.S_ISREG(p.stat().st_mode), "non-regular file in WebUI")
            entries[p.relative_to(a.REPO).as_posix()] = p
    entries["panel-artifact.json"] = a.wire(dict(format=2, product="mmsmanager-panel", deploymentRole="controller", os="Linux",
         arch=platform.machine(), nodeMajor=24, nativeLayout="sharp-sibling-v1", lockSHA256=hashlib.sha256((a.REPO / "pnpm-lock.yaml").read_bytes()).hexdigest()))
    with tempfile.NamedTemporaryFile(dir=out.parent) as tmp:
        with gzip.GzipFile(filename="", mode="wb", fileobj=tmp, mtime=0, compresslevel=6) as gz, tarfile.open(fileobj=gz, mode="w|", format=tarfile.PAX_FORMAT) as tar:
            for name, value in sorted(entries.items()):
                data = value if isinstance(value, bytes) else value.read_bytes()
                t = tarfile.TarInfo(name)
                t.size, t.mode = len(data), 0o755 if isinstance(value, Path) and value.stat().st_mode & 0o111 else 0o644
                tar.addfile(t, io.BytesIO(data))
        tmp.flush(); os.fsync(tmp.fileno()); tmp.seek(0)
        h = hashlib.sha256()
        while block := tmp.read(1 << 20):
            h.update(block)
        # Exercise the actual archive layout (including native ELF lookup), not the
        # checkout's pnpm links. Do not publish a candidate that only runs on the builder.
        with tempfile.TemporaryDirectory(dir=out.parent) as stage:
            a.verify_unpack(Path(tmp.name), h.hexdigest(), Path(stage))
            sp.run(a.probe_args(node, "http://127.0.0.1:4174"), cwd=Path(stage) / "apps/api", check=True,
                   env={k: v for k, v in os.environ.items() if k not in ("NODE_PATH","NODE_OPTIONS","LD_LIBRARY_PATH","LD_PRELOAD")})
        os.link(tmp.name, out)  # exclusive publication; never overwrites an earlier candidate
    a.sync(out.parent)
    print(f"{h.hexdigest()}  {out.name}")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out", type=Path, required=True, help="new .tar.gz path (parent must exist)")
    try:
        build(p.parse_args().out.absolute())
    except (ValueError, OSError, sp.SubprocessError) as e:
        sys.exit(str(e))
