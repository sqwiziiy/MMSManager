"""Format for a locally built panel. Reuse the Agent's locked closure and bounded extractor."""
import hashlib
import importlib.util
import json
import os
import platform
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]


def load_agent_tool(filename):
    path = HERE.parent / "agent" / filename
    spec = importlib.util.spec_from_file_location("panel_shared_" + path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


archive = load_agent_tool("mms-agentctl.py")
require, atomic, read, trusted, sync = archive.require, archive.atomic, archive.read_regular, archive.trusted_file, archive.syncdir
HEX = re.compile(r"[0-9a-f]{64}\Z")
ENTRY = "apps/api/dist/server.js"

# This entry is part of the checked package format. Do not select a runtime role
# using a user-supplied request, host name or the presence of a Java installation.
SUPERVISOR = "apps/api/dist/nodes/runtime-supervisor.js"
WORLD_HELPER = "apps/api/dist/servers/world-trash-fs.py"
CONTROLLER_ENTRY = b"""// Packaged control-plane entry. The source checkout retains an explicit legacy mode.
if (process.env.MMSMANAGER_PANEL_MODE && process.env.MMSMANAGER_PANEL_MODE !== 'controller') {
  throw new Error('This is a controller-only package. Keep the prior installation for legacy games; see the migration guide.');
}
process.env.MMSMANAGER_PANEL_MODE = 'controller';
"""


def wire(obj):
    return (json.dumps(obj, sort_keys=True, separators=(",", ":")) + "\n").encode()


def ledger(root):
    result = {}
    for table, suffix in (("__drizzle_migrations", ""), ("__mms_panel_migrations", "panel")):
        folder = root / "apps/api/drizzle" / suffix
        rows = archive.strict_json(read(folder / "meta/_journal.json", 256 * 1024))["entries"]
        require(isinstance(rows, list) and 0 < len(rows) <= 1024, "invalid migration count")
        pairs = []
        for i, row in enumerate(rows):
            tag, ts = row["tag"], row["when"]
            require(row["idx"] == i and re.fullmatch(r"[a-z0-9_]+", tag) and type(ts) is int and
                    (not pairs or pairs[-1][1] < ts), "invalid migration order or identity")
            pairs.append([hashlib.sha256(read(folder / (tag + ".sql"), 2 << 20)).hexdigest(), ts])
        result[table] = pairs
    return result


def native_layout(dest):
    """sharp's ELF RPATH needs its *sibling* by package name, not a JS module link.
    Derive both ends from the validated local dependency graph, never archive symlinks."""
    arch = {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine())
    require(arch is not None, "unsupported native sharp target")
    name = "sharp-libvips-linux-" + arch
    vendor = dest.resolve(strict=True) / "vendor"
    def package(base, module):
        target = (base / "node_modules" / module).resolve(strict=True)
        require(target.parent == vendor and re.fullmatch(r"[a-f0-9]{32}", target.name) and
                archive.strict_json(read(target / "package.json", 256 * 1024)).get("name") == module,
                "unexpected native dependency mapping")
        return target
    sharp = package(dest / "apps/api", "sharp")
    native = package(sharp, "@img/sharp-linux-" + arch)
    lib = package(native, "@img/" + name)
    require((lib / "lib").is_dir() and any((lib / "lib").glob("libvips-cpp.so.*")),
            "required native libvips missing")
    alias = vendor / name
    require(not os.path.lexists(alias), "native sibling already exists")
    alias.symlink_to(lib.name, target_is_directory=True)
    sync(vendor)


def probe_args(node, origin):
    code = ("const D=require('better-sqlite3');new D(':memory:').close();"
            "require('sharp');require('@node-rs/argon2');"
            "Promise.all([import('./dist/routes.js'),import('@mmsmanager/shared'),import('./dist/config.js')])"
            ".then(([, ,c])=>{if(c.getWebOrigin({MMSMANAGER_WEB_ORIGIN:process.argv[1]})!==process.argv[1])"
            "throw Error('origin')}).catch(()=>process.exitCode=1)")
    return [node, "--no-global-search-paths", "-e", code, origin]


def verify_unpack(path, digest, dest):
    require(HEX.fullmatch(digest or ""), "provide a trusted lowercase SHA-256 from the reviewed local build")
    size = path.lstat().st_size
    require(0 < size <= archive.PACKED, "invalid artifact size")
    archive.unpack(path, {"bytes": size, "sha256": digest}, dest, ENTRY)
    meta = archive.strict_json(read(dest / "panel-artifact.json", 16 * 1024))
    require(meta.get("format") == 2 and meta.get("deploymentRole") == "controller" and meta.get("product") == "mmsmanager-panel" and
            meta.get("nativeLayout") == "sharp-sibling-v1" and meta.get("os") == "Linux" and meta.get("arch") == platform.machine() and meta.get("nodeMajor") == 24 and
            HEX.fullmatch(meta.get("lockSHA256", "")), "incompatible panel artifact/architecture")
    require(read(dest / ENTRY, 1 << 20).startswith(CONTROLLER_ENTRY), "unexpected packaged controller entry")
    for f in (SUPERVISOR, WORLD_HELPER, "apps/api/dist/controller-main.js", "apps/agent"):
        require(not os.path.lexists(dest / f), "game-node component in panel artifact: " + f)
    for f in ("apps/web/dist/index.html", "packages/shared/dist/index.js", "apps/api/dist/deployment-preflight.js",
              "apps/api/dist/servers/official-software-catalog.js"):
        require((dest / f).is_file() and not (dest / f).is_symlink(), "incomplete panel release: " + f)
    native_layout(dest)
    return ledger(dest)
