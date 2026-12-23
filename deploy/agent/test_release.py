#!/usr/bin/env python3
"""Exercise the actual, built native assets, with a temporary non-production key and prefix."""
import copy
import hashlib
import json
import os
import shutil
import subprocess as sp
import sys
import tempfile
import tarfile
from pathlib import Path


def main():
    source=Path(sys.argv[1]).resolve();tool=Path(__file__).with_name("mms-agentctl.py").resolve()
    with tempfile.TemporaryDirectory(prefix="mms-release-test-") as tmp:
        base=Path(tmp);root=base/"root";root.mkdir(mode=0o700);assets=base/"assets";assets.mkdir()
        original=json.loads((source/"manifest.json").read_bytes());arch=os.uname().machine
        for role, ad in original["targets"][arch].items():
            f = source / ad["file"]
            with tarfile.open(f, "r:gz") as t:
                names = set(t.getnames())
            if "apps/api/dist/server.js" in names or any(n.startswith("apps/web/") for n in names):
                raise AssertionError("game-node package must not ship the panel entrypoint/WebUI")
            entry = "apps/agent/dist/main.js" if role == "transport" else "apps/api/dist/nodes/runtime-supervisor.js"
            if entry not in names:
                raise AssertionError("missing node role entrypoint: " + entry)
            if role == "runtime" and "apps/api/dist/servers/official-software-catalog.js" not in names:
                raise AssertionError("runtime archive is missing the shared official game version catalog")
            shutil.copyfile(f, assets/ad["file"])
        key=base/"temporary.key";pub=base/"temporary.pub";mp=assets/"manifest.json";sig=assets/"manifest.sig"
        sp.run(["openssl","genpkey","-algorithm","ED25519","-out",key],check=True)
        sp.run(["openssl","pkey","-in",key,"-pubout","-out",pub],check=True)
        fp=hashlib.sha256(sp.check_output(["openssl","pkey","-pubin","-in",pub,"-outform","DER"])).hexdigest()
        def sign(m):
            mp.write_text(json.dumps(m,sort_keys=True,separators=(",",":"))+"\n")
            sp.run(["openssl","pkeyutl","-sign","-inkey",key,"-rawin","-in",mp,"-out",sig],check=True)
        def run(*args, expected=None):
            r=sp.run([sys.executable,"-I",tool,"--root",root,*args],text=True,capture_output=True,timeout=240)
            if expected is not None:
                if not r.returncode or expected not in r.stderr: raise AssertionError((expected,r.stderr))
            elif r.returncode:raise AssertionError(r.stderr)
            return r.stdout
        m=copy.deepcopy(original);sign(m);common=["--manifest",mp,"--signature",sig]
        install=["install",*common,"--public-key",pub,"--fingerprint",fp,"--confirm"]
        run("install",*common,"--public-key",pub,"--fingerprint","0"*64,"--confirm",expected="fingerprint mismatch")
        run(*install); run(*install)
        opt=root/"opt/mmsmanager-agent"; data=root/"var/lib/mmsmanager-agent"
        markers={"runtime/managed/demo/world/level.dat":b"isolated test world","identity.marker":os.urandom(64),"runtime/backups/test.zip":b"fixture"}
        for n,b in markers.items():
            p=data/n;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(b);p.chmod(0o600)
        start=os.readlink(opt/"current")
        bad=copy.deepcopy(m);bad["targets"]={"aarch64" if arch=="x86_64" else "x86_64":m["targets"][arch]}
        sign(bad);run("check",*common,expected="native architecture")
        sign(m);sig.write_bytes(bytes(64));run("check",*common,expected="signature")
        nextversion=copy.deepcopy(m);nextversion["revision"]+=1;sign(nextversion);run("check",*common)
        run("update",*common,expected="confirmation")
        ad=nextversion["targets"][arch]["transport"];payload=assets/ad["file"]
        with payload.open("r+b") as f:header=f.read(1);f.seek(0);f.write(b"!")
        run("update",*common,"--confirm",expected="SHA-256 mismatch")
        if os.readlink(opt/"current")!=start:raise AssertionError("corrupt payload changed selected generation")
        with payload.open("r+b") as f:f.write(header)
        run("update",*common,"--confirm");after=os.readlink(opt/"current")
        if after==start:raise AssertionError("upgrade did not switch")
        run("rollback","--confirm")
        if os.readlink(opt/"current")!=start:raise AssertionError("rollback did not restore selection")
        # Simulate interruption after atomic selection; previous compatible version is durable.
        ident=lambda s:s.split("/",1)[1]
        (opt/"pending.json").write_text(json.dumps(dict(old=ident(start),new=ident(after),previous=ident(after),restart=False)))
        (opt/"current").unlink();(opt/"current").symlink_to(after)
        run("update",*common,"--confirm",expected="interrupted")
        run("recover","--confirm")
        if os.readlink(opt/"current")!=start:raise AssertionError("recovery selected wrong generation")
        run("uninstall","--confirm","--purge-data",expected="separate")
        run("uninstall","--confirm")
        for n,b in markers.items():
            if (data/n).read_bytes()!=b:raise AssertionError("data changed: "+n)
        if (opt/"current").exists():raise AssertionError("uninstall kept current release")
        print("PASS native staged install/reinstall, fingerprint/signature/architecture rejection, manual-only update, corruption containment, atomic selection, rollback, interrupted activation recovery and data-retaining uninstall.")


if __name__=="__main__":main()
