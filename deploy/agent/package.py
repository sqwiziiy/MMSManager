#!/usr/bin/env python3
"""Build a native, deterministic release from a clean, locked pnpm production build.

Only compiled application output and its installed production closure are archived.
Workspace/pnpm links become a constrained declarative map, never tar symlinks.
This command neither signs nor publishes artifacts.
"""
import argparse
import gzip
import hashlib
import io
import json
import os
import platform
import re
import subprocess
import tarfile
from pathlib import Path, PurePosixPath as P

REPO = Path(__file__).resolve().parents[2]
ARCH = {"x86_64": "x86_64", "aarch64": "aarch64"}
MODULE = re.compile(r"(?:@[a-zA-Z0-9._-]+/)?[a-zA-Z0-9._-]+\Z")


def wire(obj):
    return (json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode()


def closure(component):
    if component not in ("controller", "transport", "runtime"):
        raise ValueError("unknown deployment component")
    entries, links, visited = {}, {}, {}
    root = REPO / ("apps/agent" if component == "transport" else "apps/api")
    def add_tree(source, dst, ignore_modules=True):
        if not source.exists():
            raise ValueError(f"Missing build input: {source}")
        for here, dirs, names in os.walk(source):
            path = Path(here)
            dirs[:] = sorted(n for n in dirs if n not in ({".git", "node_modules"} if ignore_modules else {".git"}))
            if path == source and source.name == "better-sqlite3" and (source/"prebuilds").is_dir():
                dirs[:] = [n for n in dirs if n != "build"]  # generated GYP files contain build-host paths
            for n in dirs:
                if (path/n).is_symlink():
                    raise ValueError(f"External directory link not packaged: {path/n}")
            for n in sorted(names):
                f = path/n
                if f.is_symlink() or not f.is_file():
                    raise ValueError(f"Special build file: {f}")
                if n.endswith(".map"):  # production runtime does not need absolute-path source maps
                    continue
                entries[str(dst/f.relative_to(source))] = f
    def resolve_dep(pkg, name):
        if not MODULE.fullmatch(name) or name in (".", ".."):
            raise ValueError("Invalid dependency name")
        for p in (pkg, *pkg.parents):
            if not p.is_relative_to(REPO):
                break
            candidate = p/"node_modules"/name
            if (candidate/"package.json").is_file():
                real = candidate.resolve(strict=True)
                if not real.is_relative_to(REPO): raise ValueError("Dependency outside checkout")
                return real
        return None
    def walk(pkg):
        if pkg in visited: return visited[pkg]
        rel = pkg.relative_to(REPO)
        workspace = rel.parts[0] in ("apps","packages")
        dst = P(rel) if workspace else P("vendor")/hashlib.sha256(str(rel).encode()).hexdigest()[:32]
        visited[pkg] = dst
        meta = json.loads((pkg/"package.json").read_text())
        if workspace:
            entries[str(dst/"package.json")] = pkg/"package.json"
            add_tree(pkg/"dist",dst/"dist")
            if rel == Path("apps/api"): add_tree(pkg/"drizzle",dst/"drizzle")
        else:
            add_tree(pkg,dst)
        required = meta.get("dependencies",{})
        optional = meta.get("optionalDependencies",{})
        peer = meta.get("peerDependencies",{}) if not workspace else {}
        for name in sorted(set(required) | set(optional) | set(peer)):
            target = resolve_dep(pkg, name)
            if target:
                links[str(dst/"node_modules"/name)] = str(walk(target))
            elif name in required and name not in optional:
                raise ValueError(f"Missing locked dependency: {name} via {rel}")
        return dst
    walk(root)
    if component == "controller":
        # The controller imports shared API/service types, but has neither the
        # executable node supervisor nor the game filesystem helper.
        for name in ("apps/api/dist/nodes/runtime-supervisor.js", "apps/api/dist/servers/world-trash-fs.py"):
            del entries[name]
    elif component == "runtime":
        # The Agent never hosts the public WebUI/API; leave all on-node data and
        # protocol contracts, signed manifest format and executable paths alone.
        del entries["apps/api/dist/server.js"]
    entries["LICENSE"] = REPO/"LICENSE"
    entries["THIRD_PARTY_NOTICES.md"] = REPO/"THIRD_PARTY_NOTICES.md"
    entries["module-links.json"] = wire(links)
    return entries


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,required=True)
    parser.add_argument("--revision",type=int,required=True)
    args = parser.parse_args()
    arch = ARCH.get(platform.machine())
    if platform.system()!="Linux" or not arch or not 1<=args.revision<=2147483647:
        parser.error("Build natively on Linux x86_64/aarch64; revision must be positive")
    major = int(subprocess.check_output(["node","-p","process.versions.node.split('.')[0]"],text=True))
    if major!=24: parser.error("Use locked Node.js 24 LTS for release builds")
    # Verify native code executes on the build target; do not relabel an x64 archive as ARM.
    subprocess.run(["node","-e","const D=require('better-sqlite3');new D(':memory:').close()"],cwd=REPO/"apps/api",check=True)
    args.out.mkdir(exist_ok=True,parents=True)
    artifacts = {}
    for component in ("transport","runtime"):
        entries = closure(component)
        file = f"mms-agent-{args.revision}-{arch}-{component}.tar.gz"
        path = args.out/file
        with path.open("wb") as raw, gzip.GzipFile(filename="",mode="wb",mtime=0,fileobj=raw,compresslevel=6) as gz, tarfile.open(fileobj=gz,mode="w|",format=tarfile.PAX_FORMAT) as tar:
            for name, value in sorted(entries.items()):
                data = value if isinstance(value,bytes) else value.read_bytes()
                t = tarfile.TarInfo(name)
                t.size, t.mode = len(data), 0o755 if isinstance(value,Path) and value.stat().st_mode & 0o111 else 0o644
                tar.addfile(t,io.BytesIO(data))
        artifacts[component] = dict(file=file,bytes=path.stat().st_size,sha256=hashlib.sha256(path.read_bytes()).hexdigest())
    ledger = json.loads((REPO/"apps/api/drizzle/meta/_journal.json").read_text())["entries"]
    version = json.loads((REPO/"apps/agent/package.json").read_text())["version"]
    if len(ledger)!=40: raise SystemExit("Data contract changed: review installer compatibility before packaging")
    manifest = dict(format=1,product="mmsmanager-agent",version=version,revision=args.revision,protocol=1,schema=40,nodeMajor=major,targets={arch:artifacts})
    (args.out/"manifest.json").write_bytes(wire(manifest))
    print(wire(manifest).decode(),end="")


if __name__=="__main__":
    main()
