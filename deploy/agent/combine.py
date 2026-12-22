#!/usr/bin/env python3
"""Compose two audited unsigned, same-revision native manifests for offline signing."""
import argparse
import hashlib
import json
import os
import stat
import re
from pathlib import Path


def ordinary(path,limit):
    f=os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb")
    st=os.fstat(f.fileno())
    if not stat.S_ISREG(st.st_mode) or st.st_size>limit: f.close();raise SystemExit("invalid release input file")
    return f


def unique(pairs):
    result=dict(pairs)
    if len(result)!=len(pairs):raise SystemExit("duplicate manifest fields")
    return result


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument("x86_64",type=Path);p.add_argument("aarch64",type=Path);p.add_argument("--out",type=Path,required=True)
    args=p.parse_args(); release=None; targets={}
    if not os.getuid():raise SystemExit("combine unsigned artifacts as an unprivileged user")
    args.out.mkdir(exist_ok=False,parents=True)
    for arch in ("x86_64","aarch64"):
        base=getattr(args,arch)
        with ordinary(base/"manifest.json",65536) as f:
            raw=f.read(65537)
        if len(raw)>65536:raise SystemExit("manifest too large")
        m=json.loads(raw,object_pairs_hook=unique)
        if not isinstance(m,dict) or set(m)!={"product","format","nodeMajor","schema","protocol","revision","version","targets"} or m["product"]!="mmsmanager-agent" or not all(type(m[k]) is int and m[k]==v for k,v in (("format",1),("nodeMajor",24),("schema",40),("protocol",1))) or type(m["revision"]) is not int or not 1<=m["revision"]<=2147483647 or not isinstance(m["version"],str) or len(m["version"])>32 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?",m["version"]):
            raise SystemExit("invalid unsigned manifest metadata")
        target=m.pop("targets")
        if release is not None and m!=release: raise SystemExit("incompatible native release identities")
        if set(target)!={arch} or set(target[arch])!={"runtime","transport"}: raise SystemExit("unexpected architecture or components")
        release=m;targets[arch]=target[arch]
        for kind, a in target[arch].items():
            name=f"mms-agent-{m['revision']}-{arch}-{kind}.tar.gz"
            if not isinstance(a,dict) or set(a)!={"file","bytes","sha256"} or a["file"]!=name or type(a["bytes"]) is not int or not 1<=a["bytes"]<=256*1024**2 or not isinstance(a["sha256"],str) or not re.fullmatch(r"[a-f0-9]{64}",a["sha256"]): raise SystemExit("invalid artifact descriptor")
            with ordinary(base/name,256*1024**2) as src,(args.out/name).open("xb") as dst:
                h=hashlib.sha256();n=0
                while data:=src.read(1024**2):
                    n+=len(data)
                    if n>256*1024**2: raise SystemExit("archive too large")
                    h.update(data);dst.write(data)
            if h.hexdigest()!=a["sha256"] or n!=a["bytes"]: raise SystemExit("native artifact mismatch")
    release["targets"]=targets
    (args.out/"manifest.json").write_text(json.dumps(release,sort_keys=True,separators=(",",":"))+"\n")


if __name__=="__main__": main()
