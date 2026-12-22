#!/usr/bin/python3 -I
"""Local-only MMSManager Agent installation and maintenance. Never a panel RPC."""
import argparse
import contextlib
import datetime
import errno
import fcntl
import getpass
import gzip
import hashlib
import http.client
import json
import os
import platform
import pwd
import re
import shutil
import sqlite3
import ssl
import stat
import subprocess as sp
import sys
import tarfile
import tempfile
import uuid
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

HEX = re.compile(r"[a-f0-9]{64}\Z")
PART = r"(?:vendor/[a-f0-9]{32}|packages/shared|apps/(?:api|agent))"
LINK = re.compile(PART+r"/node_modules/(?:@[A-Za-z0-9._-]+/)?[A-Za-z0-9._-]+\Z")
TARGET = re.compile(r"(?:vendor/[a-f0-9]{32}|packages/shared)\Z")
SERVICE = "mmsmanager-agent"
UNITS = (SERVICE, SERVICE+"-runtime")
MiB = 1024**2
PACKED, EXPANDED = 256*MiB, 600*MiB
SAFE_PATH = "/usr/sbin:/usr/bin:/sbin:/bin"
ENV = {"PATH":SAFE_PATH, "LANG":"C", "SYSTEMD_PAGER":"cat", "SYSTEMD_COLORS":"0"}
CONFIRM = "explicit local confirmation required: pass --confirm"


def require(ok, text):
    if not ok: raise ValueError(text)


def strict_json(data):
    def pairs(xs):
        result = dict(xs)
        require(len(result)==len(xs),"duplicate JSON field")
        return result
    return json.loads(data,object_pairs_hook=pairs)


def checknum(v, low, high):
    return type(v) is int and low <= v <= high


def digest(b): return hashlib.sha256(b).hexdigest()


def read_regular(path, limit, private=False, trusted=False):
    fd = os.open(path, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
    with os.fdopen(fd,"rb") as f:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_size<=limit,"invalid or oversized input file")
        if trusted:
            require(s.st_nlink==1 and s.st_uid==os.geteuid() and not(s.st_mode & 0o022),"unsafe ownership or permissions of installed management file")
        if private:
            owners={os.getuid()}
            if os.getuid()==0 and os.environ.get("SUDO_UID","").isdigit(): owners.add(int(os.environ["SUDO_UID"]))
            require(s.st_nlink==1 and s.st_uid in owners and not(s.st_mode & 0o077),"ticket must be a private, single-link file owned by the operator")
        b=f.read(limit+1)
        require(len(b)==s.st_size,"input changed during read")
        return b


def trusted_file(path,limit): return read_regular(path,limit,trusted=True)

def syncdir(path):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)


def atomic(path, data, mode=0o644):
    fd,name=tempfile.mkstemp(prefix=".mms-",dir=path.parent)
    try:
        with os.fdopen(fd,"wb") as f:
            os.fchmod(fd,mode); f.write(data); f.flush(); os.fsync(fd)
        os.replace(name,path); syncdir(path.parent)
    finally:
        with contextlib.suppress(FileNotFoundError): os.unlink(name)


def write_json(path, data):
    atomic(path,(json.dumps(data,sort_keys=True)+"\n").encode())


def openssl(*args, data=b""):
    r=sp.run(["/usr/bin/openssl",*args],input=data,stdout=sp.PIPE,stderr=sp.DEVNULL,env=ENV,timeout=10)
    require(r.returncode==0,"signature or public-key verification failed")
    return r.stdout


def verify_manifest(raw,sig,pem):
    der=openssl("pkey","-pubin","-outform","DER",data=pem)
    require(len(der)==44 and der.startswith(bytes.fromhex("302a300506032b6570032100")),"Ed25519 public key required")
    require(len(raw)<=64*1024 and len(sig)==64,"invalid manifest/signature size")
    # Ed25519 one-shot OpenSSL verification requires seekable input.
    with tempfile.TemporaryDirectory() as d:
        for name,val in (("m",raw),("s",sig),("k",pem)): (Path(d)/name).write_bytes(val)
        openssl("pkeyutl","-verify","-pubin","-inkey",d+"/k","-rawin","-in",d+"/m","-sigfile",d+"/s")
    m=strict_json(raw)
    require(isinstance(m,dict) and set(m)=={"format","product","version","revision","protocol","schema","nodeMajor","targets"},"unexpected release format")
    require(checknum(m["format"],1,1) and m["product"]=="mmsmanager-agent" and isinstance(m["version"],str) and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?",m["version"]) and len(m["version"])<=32,"invalid release identity")
    require(checknum(m["revision"],1,2147483647) and checknum(m["protocol"],1,1) and checknum(m["schema"],40,40) and checknum(m["nodeMajor"],24,24),"unsupported revision, protocol, data schema or Node version")
    require(isinstance(m["targets"],dict) and m["targets"] and set(m["targets"])<={"x86_64","aarch64"},"unknown architecture")
    for parts in m["targets"].values():
        require(isinstance(parts,dict) and set(parts)=={"transport","runtime"},"missing release components")
        for a in parts.values():
            require(isinstance(a,dict) and set(a)=={"file","bytes","sha256"} and isinstance(a["file"],str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.tar\.gz",a["file"]) and checknum(a["bytes"],1,PACKED) and isinstance(a["sha256"],str) and HEX.fullmatch(a["sha256"]),"invalid component descriptor")
    return m, digest(der)


def safe_member(n):
    return isinstance(n,str) and len(n.encode())<=1024 and all(s not in ("",".","..") for s in n.split("/")) and "\\" not in n and not any(ord(c)<32 or ord(c)==127 for c in n)


def unpack(file, descriptor, dest, entry):
    # Snapshot exact bytes into anonymous storage; verify before a single archive member is used.
    fd=os.open(file,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,"rb") as src, tempfile.TemporaryFile(dir=dest.parent) as verified, tempfile.TemporaryFile(dir=dest.parent) as plain:
        st=os.fstat(src.fileno()); require(stat.S_ISREG(st.st_mode) and st.st_size==descriptor["bytes"],"artifact size mismatch")
        h=hashlib.sha256(); n=0
        while chunk:=src.read(MiB):
            n+=len(chunk); require(n<=descriptor["bytes"],"artifact changed"); h.update(chunk); verified.write(chunk)
        require(n==descriptor["bytes"] and h.hexdigest()==descriptor["sha256"],"artifact SHA-256 mismatch")
        verified.seek(0); size=0
        with gzip.GzipFile(fileobj=verified) as gz:
            while chunk:=gz.read(MiB):
                size+=len(chunk); require(size<=EXPANDED,"archive expansion limit"); plain.write(chunk)
        plain.seek(0); seen=set()
        with tarfile.open(fileobj=plain,mode="r:") as tar:
            for t in tar:
                require(t.type in (tarfile.REGTYPE,tarfile.AREGTYPE) and not t.sparse and safe_member(t.name) and t.name not in seen and len(seen)<50000 and t.size<=128*MiB and 0<=t.size and not(t.mode & 0o7000),"unsafe archive member")
                seen.add(t.name); p=dest/t.name
                p.parent.mkdir(parents=True,exist_ok=True)
                with p.open("xb") as f:
                    shutil.copyfileobj(tar.extractfile(t),f,MiB); require(f.tell()==t.size,"truncated archive member")
                p.chmod(0o755 if t.mode & 0o111 else 0o644)
    require(entry in seen and "module-links.json" in seen,"missing component entry point")
    links=strict_json(read_regular(dest/"module-links.json",MiB))
    require(isinstance(links,dict) and len(links)<=2000,"invalid dependency map")
    for name,target in links.items():
        require(isinstance(name,str) and isinstance(target,str) and LINK.fullmatch(name) and TARGET.fullmatch(target) and safe_member(name) and (dest/target).is_dir() and (dest/target/"package.json").is_file(),"unsafe dependency link")
        p=dest/name
        # The schema permits only one leaf below node_modules (optionally scoped).
        # Check for parent links explicitly, including ones created earlier.
        require(not any(q.is_symlink() for q in (p.parent,*p.parent.parents) if q.is_relative_to(dest)),"nested dependency link")
        p.parent.mkdir(parents=True,exist_ok=True); p.symlink_to(os.path.relpath(dest/target,p.parent))
    # Flush file contents and directory entries before making the tree reachable.
    for here,_,files in os.walk(dest,topdown=False):
        for name in files:
            p=Path(here)/name
            if not p.is_symlink():
                with p.open("rb") as f: os.fsync(f.fileno())
        syncdir(here)


def tree_digest(root):
    h=hashlib.sha256()
    def owned_dir(path):
        st=path.lstat();require(stat.S_ISDIR(st.st_mode) and st.st_uid==os.geteuid() and not(st.st_mode & 0o7022),"unsafe permissions or owner of release directory")
    owned_dir(root)
    names=[]
    def onerror(e): raise e
    for here,dirs,files in os.walk(root,topdown=True,followlinks=False,onerror=onerror):
        owned_dir(Path(here))
        for n in dirs+files:
            path=Path(here)/n;st=path.lstat()
            require(st.st_uid==os.geteuid() and (stat.S_ISLNK(st.st_mode) or not(st.st_mode&0o7022)),"unsafe permissions or owner of installed component")
            names.append(path)
    for path in sorted(names):
        name=str(path.relative_to(root)).encode()
        st=path.lstat(); h.update(len(name).to_bytes(4,"big")+name+st.st_mode.to_bytes(4,"big"))
        if stat.S_ISLNK(st.st_mode): h.update(digest(os.readlink(path).encode()).encode())
        elif stat.S_ISREG(st.st_mode):
            require(st.st_nlink==1,"unexpected hardlink in installed component")
            sub=hashlib.sha256()
            with path.open("rb") as f:
                while b:=f.read(MiB): sub.update(b)
            h.update(sub.digest())
        else: require(stat.S_ISDIR(st.st_mode),"special file in installed release")
    return h.hexdigest()

def unit(part):
    net=part=="transport"
    env=("EnvironmentFile=/etc/mmsmanager-agent/agent.env\n"
         "EnvironmentFile=/opt/mmsmanager-agent/current/release.env\n"
         "Environment=MMS_AGENT_EXTERNAL_SUPERVISOR=1\n"
         "Environment=MMS_AGENT_ENROLLMENT_FILE=/var/lib/mmsmanager-agent/enroll.json\n") if net else ""
    entry="apps/agent/dist/main.js" if net else "apps/api/dist/nodes/runtime-supervisor.js"
    fence="" if net else "ConditionPathExists=!/opt/mmsmanager-agent/runtime-maintenance\n"
    return f"""# Managed by mms-agentctl; no lifecycle dependencies between units.
[Unit]
Description=MMSManager Agent {part}
After=network-online.target
Wants=network-online.target
ConditionPathExists=/etc/mmsmanager-agent/agent.env
{fence}StartLimitIntervalSec=0
[Service]
Type=exec
User=mmsmanager-agent
Group=mmsmanager-agent
UMask=0077
StateDirectory=mmsmanager-agent
StateDirectoryMode=0700
WorkingDirectory=/opt/mmsmanager-agent/current/{part}
Environment=MMS_AGENT_STATE_DIR=/var/lib/mmsmanager-agent
Environment=MMSMANAGER_DATA_DIR=/var/lib/mmsmanager-agent/runtime
{env}ExecStart=/usr/bin/node /opt/mmsmanager-agent/current/{part}/{entry}
Restart=on-failure
RestartSec=10
TimeoutStopSec=90
KillMode=mixed
NoNewPrivileges=true
CapabilityBoundingSet=
AmbientCapabilities=
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
LockPersonality=true
[Install]
WantedBy=multi-user.target
""".encode()


class Host:
    def __init__(self,root):
        self.test=root is not None
        self.root=Path(root).absolute() if self.test else Path("/")
        if self.test:
            s=self.root.lstat()
            require(os.getuid()!=0 and self.root==self.root.resolve() and stat.S_ISDIR(s.st_mode) and s.st_uid==os.getuid() and not(s.st_mode&0o077),"staged root must be private, non-root owned; never use --root as root")
        else: require(os.geteuid()==0,"run locally as root (or as an ordinary user with a private --root fixture)")
        self.opt=self.root/"opt/mmsmanager-agent"; self.cfg=self.root/"etc/mmsmanager-agent"; self.data=self.root/"var/lib/mmsmanager-agent"
        self.units=self.root/"etc/systemd/system"; self.cli=self.root/"usr/local/bin/mms-agentctl"
        require(platform.system()=="Linux" and platform.machine() in {"x86_64","aarch64"},"requires Linux x86_64 or ARM64")
        self.arch=platform.machine()

    def secure_dir(self,p):
        if p==self.root: return
        self.secure_dir(p.parent)
        try: p.mkdir(mode=0o755)
        except FileExistsError: pass
        s=p.lstat()
        require(stat.S_ISDIR(s.st_mode) and s.st_uid==os.geteuid() and not(s.st_mode&0o022),"unsafe system directory: "+str(p))

    def lock(self):
        self.secure_dir(self.opt)
        fd=os.open(self.opt/"lock",os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
        try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError: os.close(fd); raise ValueError("another operator command is active")
        return fd

    def ensure_host(self):
        libc,version=platform.libc_ver()
        require(libc=="glibc" and tuple(map(int,version.split(".")[:2]))>=(2,34),"glibc >= 2.34 required")
        self.node=shutil.which("node") if self.test else "/usr/bin/node"
        require(self.node and Path(self.node).is_file(),"install Node.js 24 LTS at /usr/bin/node")
        majors=sp.check_output([self.node,"--version"],env=ENV,text=True).strip()
        require(majors.startswith("v24."),"install Node.js 24 LTS (no Git, pnpm or compiler needed)")
        if not self.test:
            require(Path("/run/systemd/system").is_dir(),"a running systemd system manager is required")
        return majors

    def state(self,name):
        if self.test: return "inactive"
        r=sp.run(["/usr/bin/systemctl","show","--property=ActiveState","--property=LoadState",name+".service"],env=ENV,capture_output=True,text=True,timeout=15)
        props=dict(line.split("=",1) for line in r.stdout.splitlines() if "=" in line)
        value=props.get("ActiveState")
        if props.get("LoadState")=="not-found" and value=="inactive" and r.returncode in (0,4) and not self.label() and not (self.units/(name+".service")).exists(): return "inactive"
        require(r.returncode==0 and props.get("LoadState")=="loaded" and value in {"active","inactive","failed"},"unit is changing or its status is unknown: "+name)
        return value

    def system(self,*args):
        if not self.test:
            sp.run(["/usr/bin/systemctl",*args],env=ENV,check=True,timeout=120)

    def account(self,create=False):
        if self.test: return {"user":os.getuid(),"group":os.getgid(),"extra_groups":[]}
        try: acct=pwd.getpwnam(SERVICE)
        except KeyError:
            require(create,"service account not installed")
            shell="/usr/sbin/nologin"
            require(Path(shell).is_file(),"nologin shell not found")
            sp.run(["/usr/sbin/useradd","--system","--user-group","--home-dir",str(self.data),"--no-create-home","--shell",shell,SERVICE],env=ENV,check=True)
            acct=pwd.getpwnam(SERVICE)
        import grp
        require(acct.pw_uid!=0 and acct.pw_gid!=0 and acct.pw_dir==str(self.data) and grp.getgrgid(acct.pw_gid).gr_name==SERVICE and acct.pw_shell in ("/usr/sbin/nologin","/sbin/nologin","/bin/false","/usr/bin/nologin") and not any(SERVICE in g.gr_mem and g.gr_gid!=acct.pw_gid for g in grp.getgrall()),"unsafe existing service account; manual review required")
        return {"user":acct.pw_uid,"group":acct.pw_gid,"extra_groups":[]}

    def as_agent(self,args,**kw):
        opts={} if self.test else self.account()
        return sp.run(args,env=ENV,timeout=30,check=True,**opts,**kw)

    def ledger(self,obj):
        api=obj/"apps/api/drizzle"; rows=strict_json(read_regular(api/"meta/_journal.json",256*1024))["entries"]
        require(isinstance(rows,list) and len(rows)==40,"unexpected candidate migration ledger")
        pairs=[]
        for i,r in enumerate(rows):
            tag=r["tag"]
            require(r["idx"]==i and re.fullmatch(r"[a-z0-9_]+",tag) and checknum(r["when"],1,2**53-1),"invalid packaged migration")
            pairs.append([digest(read_regular(api/(tag+".sql"),2*MiB)),r["when"]])
        return pairs

    def inspect_db(self,label=None,expected=None):
        # Fixed, non-privileged, bounded read. Never load a service-writable database as root.
        if expected is None:
            current=label or self.label(); require(current,"no trusted runtime contract")
            ad=self.metadata(current)["targets"][self.arch]["runtime"]
            expected=self.ledger(self.opt/"objects"/ad["sha256"])
        code="""import os,json,sqlite3,sys,stat
p=sys.argv[1]
try: st=os.lstat(p)
except FileNotFoundError: print('null');sys.exit(0)
assert stat.S_ISREG(st.st_mode) and st.st_nlink==1 and st.st_uid==os.geteuid() and not(st.st_mode & 0o077)
c=sqlite3.connect('file:'+p+'?mode=ro',uri=True,timeout=2)
c.execute('pragma trusted_schema=off');c.execute('pragma query_only=on')
print(json.dumps(c.execute('select substr(hash,1,65), CAST(created_at AS integer) from __drizzle_migrations order by created_at limit 41').fetchall()))
"""
        observed=strict_json(self.as_agent(["/usr/bin/python3","-I","-c",code,str(self.data/"runtime/registry.sqlite")],capture_output=True,text=True).stdout)
        require(observed is None or observed==expected,"existing SQLite migration identities differ; no automatic migration or rollback")

    def quiet_registry(self):
        # The supervisor may have exited unexpectedly. "inactive" alone is not proof
        # of safe runtime replacement. Do not repair or clear signed/uncertain receipts.
        code="""import os,sqlite3,sys
p=sys.argv[1]
try:os.lstat(p)
except FileNotFoundError:sys.exit(0)
c=sqlite3.connect('file:'+p+'?mode=ro',uri=True,timeout=2)
c.execute('pragma trusted_schema=off');c.execute('pragma query_only=on')
for table,expr in (
 ('local_server_runtime',"status NOT IN ('stopped','crashed') OR process_pid IS NOT NULL"),
 ('world_trash','pending != 0'),
 ('local_server_backup_restores',"status NOT IN ('completed','rolled-back')"),
 ('local_server_world_operations',"status NOT IN ('completed','rolled-back')"),
 ('local_server_automation_jobs',"status='running'"),
 ('server_install_operations',"status NOT IN ('completed','failed','cancelled')"),
 ('node_data_receipts',"state IN ('running','uncertain')"),
 ('runtime_inbox',"status IN ('received','unknown')")):
 if c.execute('SELECT 1 FROM '+table+' WHERE '+expr+' LIMIT 1').fetchone():sys.exit(2)
"""
        try:self.as_agent(["/usr/bin/python3","-I","-c",code,str(self.data/"runtime/registry.sqlite")],capture_output=True)
        except sp.CalledProcessError:raise ValueError("registry not quiescent or unavailable: inspect live processes, world/backup and command journals; no records changed") from None

    def services(self):
        self.secure_dir(self.units);self.secure_dir(self.cli.parent)
        self.secure_dir(self.data.parent)
        identity=self.account(create=True)
        try: self.data.mkdir(mode=0o700)
        except FileExistsError: pass
        else:
            if not self.test: os.chown(self.data,identity["user"],identity["group"])
        s=self.data.lstat()
        require(stat.S_ISDIR(s.st_mode) and not(s.st_mode & 0o077) and s.st_uid==identity["user"],"existing agent state must be a private owned directory")
        for idx,name in enumerate(UNITS):
            p=self.units/(name+".service"); content=unit(("transport","runtime")[idx])
            if p.exists() or p.is_symlink(): require(trusted_file(p,16384)==content,"refusing to overwrite an unmanaged or locally modified unit: "+name)
            else: atomic(p,content)
        script=read_regular(Path(__file__).absolute(),1*MiB)
        if self.cli.exists() or self.cli.is_symlink(): require(trusted_file(self.cli,1*MiB)==script,"operator CLI differs; verify and replace it manually")
        else: atomic(self.cli,script,0o755)
        self.system("daemon-reload");self.system("enable",*(u+".service" for u in UNITS))

    def label(self,link="current"):
        p=self.opt/link
        if not p.is_symlink():
            require(not p.exists(),"invalid release pointer")
            return None
        v=os.readlink(p)
        require(re.fullmatch(r"releases/r[1-9][0-9]*-[a-f0-9]{64}",v),"invalid release pointer")
        return v.split("/")[1]

    def point(self,key,label):
        p=self.opt/key
        if not label:
            p.unlink(missing_ok=True); syncdir(p.parent); return
        t=self.opt/(".ptr-"+uuid.uuid4().hex)
        try:
            t.symlink_to("releases/"+label);os.replace(t,p);syncdir(self.opt)
        finally: t.unlink(missing_ok=True)

    def metadata(self,label,deep=False):
        require(isinstance(label,str) and re.fullmatch(r"r[1-9][0-9]*-[a-f0-9]{64}",label),"invalid generation")
        rd=self.opt/"releases"/label
        for directory in (self.opt/"releases",rd,self.opt/"objects",self.cfg):
            st=directory.lstat()
            require(stat.S_ISDIR(st.st_mode) and st.st_uid==os.geteuid() and not(st.st_mode & 0o7022),"unsafe installed release directory")
        raw=trusted_file(rd/"manifest.json",64*1024)
        m,_=verify_manifest(raw,trusted_file(rd/"manifest.sig",64),trusted_file(self.cfg/"release.pub",2048))
        require(label==f"r{m['revision']}-{digest(raw)}","installed manifest name mismatch")
        if deep:
            require(trusted_file(rd/"release.env",1024)==f"MMS_AGENT_RELEASE_REVISION={m['revision']}\n".encode(),"installed release environment changed")
            att=strict_json(trusted_file(rd/"receipt.json",1024))
            for k,ad in m["targets"][self.arch].items():
                require(os.readlink(rd/k)=="../../objects/"+ad["sha256"] and tree_digest(self.opt/"objects"/ad["sha256"])==att[k],"installed component changed, refusing activation")
        return m

    def prepare(self,path,sig,keyfile,pin,action):
        self.ensure_host()
        raw=read_regular(path,64*1024); signature=read_regular(sig,64)
        existing=self.cfg/"release.pub"
        if action=="install":
            require(keyfile and pin and HEX.fullmatch(pin),"a separately trusted SHA-256 SPKI fingerprint is mandatory")
            key=read_regular(keyfile,2048)
        else: key=trusted_file(existing,2048)
        m,fp=verify_manifest(raw,signature,key)
        if pin: require(fp==pin,"release signing fingerprint mismatch")
        if existing.exists(): require(openssl("pkey","-pubin","-outform","DER",data=trusted_file(existing,2048))==openssl("pkey","-pubin","-outform","DER",data=key),"refusing to replace pinned signing key")
        require(self.arch in m["targets"],"no signed release for native architecture")
        current=self.label(); prev=self.metadata(current) if current else None
        require(action=="install" or current,"install first")
        if prev: require(m["schema"]==prev["schema"] and m["protocol"]==prev["protocol"],"incompatible schema/protocol; manual migration required")
        label=f"r{m['revision']}-{digest(raw)}"
        history=self.opt/"accepted"
        if history.exists():
            revisions={int(p.name):p for p in history.iterdir() if p.name.isdigit()}
            known=revisions.get(m["revision"])
            if known: require(trusted_file(known,128).decode()==digest(raw),"release revision changed after acceptance")
            require(not revisions or m["revision"]>=max(revisions) or label==current,"release replay; use explicit rollback")
        print(f"Installed: {prev['version']} r{prev['revision']}" if prev else "Installed: none")
        print(f"Verified candidate: {m['version']} r{m['revision']} ({self.arch}, protocol {m['protocol']}, schema {m['schema']})")
        return m,raw,signature,key,label,prev

    @contextlib.contextmanager
    def fence(self,needed):
        if not needed: yield; return
        marker=self.opt/"runtime-maintenance"
        atomic(marker,b"supervisor activation fenced by local operator\n")
        try:
            require(self.state(UNITS[1])=="inactive","supervisor must already be stopped; no games or jobs were stopped")
            self.quiet_registry()
            if not self.test:
                uid=self.account()["user"]
                pid=sp.check_output(["/usr/bin/systemctl","show","--property=MainPID","--value",UNITS[0]+".service"],env=ENV,text=True,timeout=10).strip()
                require(pid.isdigit(),"cannot establish transport process identity")
                # Dedicated account: conservatively refuse while any *other* process lives.
                # This never adopts or signals a process based on its PID.
                for proc in Path("/proc").iterdir():
                    if not proc.name.isdigit() or proc.name==pid: continue
                    try: owner=proc.stat().st_uid
                    except FileNotFoundError: continue
                    require(owner!=uid,"another service-account process is alive; unsafe to replace supervisor")
            yield
        finally:
            if not (self.opt/"pending.json").exists(): marker.unlink(missing_ok=True);syncdir(self.opt)

    def activate(self,old,new,start_net):
        a=self.metadata(old) if old else None; b=self.metadata(new)
        changes=a is not None and a["targets"][self.arch]["runtime"]["sha256"]!=b["targets"][self.arch]["runtime"]["sha256"]
        with self.fence(changes): self._activate(old,new,start_net)

    def _activate(self,old,new,start_net):
        a=self.metadata(old) if old else None; b=self.metadata(new,deep=True)
        if a:
            require(a["schema"]==b["schema"] and a["protocol"]==b["protocol"],"unsafe rollback: schema or protocol changed")
            self.inspect_db()
        if a and a["targets"][self.arch]["runtime"]["sha256"]!=b["targets"][self.arch]["runtime"]["sha256"]:
            require(self.state(UNITS[1])=="inactive","supervisor changes deferred. Stop games/jobs safely and quiesce the supervisor locally; no services stopped")
        journal=self.opt/"pending.json"
        write_json(journal,dict(old=old,new=new,previous=self.label("previous"),restart=start_net))
        self.point("current",new)
        try:
            if start_net:
                self.system("restart",UNITS[0]+".service")
                self.stable_transport()
            self.point("previous",old)
        except Exception:
            # Data compatibility was checked above; do not copy, restore or rewrite SQLite.
            if old:
                self.inspect_db(); self.point("current",old)
                if start_net: self.system("restart",UNITS[0]+".service"); self.stable_transport()
            else: self.point("current",None)
            journal.unlink();syncdir(self.opt)
            raise
        journal.unlink(); syncdir(self.opt)

    def stable_transport(self):
        if self.test: return
        import time
        one=None
        for _ in range(4):
            time.sleep(1)
            require(self.state(UNITS[0])=="active","transport failed; rolling back")
            pid=sp.check_output(["/usr/bin/systemctl","show","--property=MainPID","--value",UNITS[0]+".service"],env=ENV,text=True,timeout=10).strip()
            require(pid.isdigit() and int(pid)>0 and (one is None or pid==one),"transport restart loop; rolling back")
            one=pid

    def install(self,args):
        m,raw,sig,key,label,prev=self.prepare(args.manifest,args.signature,args.public_key,args.fingerprint,args.action)
        if args.action=="check": return
        require(args.confirm,CONFIRM)
        parts=m["targets"][self.arch]; current=self.label()
        if prev and prev["targets"][self.arch]["runtime"]["sha256"]!=parts["runtime"]["sha256"]:
            require(self.state(UNITS[1])=="inactive","runtime update deferred: stop Minecraft and jobs before quiescing supervisor; no services stopped")
        self.secure_dir(self.cfg); self.secure_dir(self.opt/"objects"); self.secure_dir(self.opt/"releases"); self.secure_dir(self.opt/"accepted")
        if not current and not self.test:
            require(all(self.state(n) in ("inactive","failed") for n in UNITS),"existing active services require manual migration")
        self.account(create=True)

        entries={"transport":"apps/agent/dist/main.js","runtime":"apps/api/dist/nodes/runtime-supervisor.js"}
        owners={}
        for k,ad in parts.items():
            obj=self.opt/"objects"/ad["sha256"]
            with tempfile.TemporaryDirectory(dir=self.opt/"objects",prefix=".stage-") as stage:
                sd=Path(stage)/"payload";sd.mkdir(mode=0o755)
                unpack(Path(args.manifest).parent/ad["file"],ad,sd,entries[k]);owners[k]=tree_digest(sd)
                if obj.exists():
                    require(tree_digest(obj)==owners[k],"cached component is corrupt; refusing reuse")
                else: os.rename(sd,obj); syncdir(obj.parent)
        candidate=self.ledger(self.opt/"objects"/parts["runtime"]["sha256"])
        if prev:
            require(self.ledger(self.opt/"objects"/prev["targets"][self.arch]["runtime"]["sha256"])==candidate,"existing and candidate migration identities differ; no auto-migration")
        if self.data.exists(): self.inspect_db(expected=candidate)
        # Native-loader smoke test runs as the service account, not the installer user/root.
        node=self.node
        runtime=self.opt/"objects"/parts["runtime"]["sha256"]/"apps/api"
        self.as_agent([node,"-e","const D=require('better-sqlite3');new D(':memory:').close()"],cwd=runtime,capture_output=True)
        tr=self.opt/"objects"/parts["transport"]["sha256"]/"apps/agent"
        self.as_agent([node,"--input-type=module","-e","await import('./dist/inventory.js');await import('./dist/runtime.js')"],cwd=tr,capture_output=True)
        if not (self.cfg/"release.pub").exists(): atomic(self.cfg/"release.pub",key)
        release=self.opt/"releases"/label
        if not release.exists():
            with tempfile.TemporaryDirectory(dir=release.parent) as stage:
                rd=Path(stage)/"release";rd.mkdir(mode=0o755)
                for k,ad in parts.items(): (rd/k).symlink_to("../../objects/"+ad["sha256"])
                atomic(rd/"manifest.json",raw); atomic(rd/"manifest.sig",sig);write_json(rd/"receipt.json",owners)
                atomic(rd/"release.env",f"MMS_AGENT_RELEASE_REVISION={m['revision']}\n".encode())
                os.rename(rd,release);syncdir(release.parent)
        self.metadata(label,deep=True)
        if args.action=="install": self.services()
        net=self.state(UNITS[0])=="active"
        accept=self.opt/"accepted"/str(m["revision"])
        atomic(accept,digest(raw).encode())
        if current!=label: self.activate(current,label,net)
        print("Installed and verified. Existing game data and Java installations were not modified.")

    def enroll(self,args):
        require(self.label(),"install first")
        url=urlsplit(args.panel)
        require(url.scheme=="https" and url.netloc and args.panel=="https://"+url.netloc and not url.username and not url.password and
                re.fullmatch(r"(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[1-9][0-9]{0,4})?",url.netloc) and url.port!=443,"provide a canonical HTTPS origin only (no credentials, path, query, default port or interpolation)")
        ca=read_regular(args.ca_file,256*1024) if args.ca_file else None
        config=self.cfg/"agent.env"
        if config.exists():
            old=trusted_file(config,8192).decode().splitlines()
            require(old and old[0]=="MMS_AGENT_PANEL="+args.panel,"existing registration is bound to another panel")
            if not ca and "MMS_AGENT_CA_FILE=/etc/mmsmanager-agent/ca.pem" in old: ca=trusted_file(self.cfg/"ca.pem",256*1024)
        verify_panel(args.panel,ca)
        if args.ticket_file: raw=read_regular(args.ticket_file,4096,private=True)
        else:
            require(sys.stdin.isatty(),"use --ticket-file for non-interactive enrollment")
            raw=getpass.getpass("Paste the one-time registration JSON (input hidden): ").encode()
        require(len(raw)<=4096,"ticket too large")
        t=strict_json(raw)
        require(isinstance(t,dict) and set(t)=={"nodeId","token","expiresAt"} and isinstance(t["nodeId"],str) and str(uuid.UUID(t["nodeId"]))==t["nodeId"] and isinstance(t["token"],str) and re.fullmatch(r"[a-zA-Z0-9_-]{43}",t["token"]) and isinstance(t["expiresAt"],str) and t["expiresAt"].endswith("Z") and datetime.datetime.fromisoformat(t["expiresAt"][:-1]+"+00:00")>datetime.datetime.now(datetime.timezone.utc),"invalid or expired one-time ticket")
        # Trusted fixed helper drops privileges before touching any service-owned path.
        code="""import json,os,sqlite3,sys,tempfile
os.umask(0o077);os.chdir(sys.argv[1])
raw=sys.stdin.buffer.read(4097); ticket=json.loads(raw)
if os.path.lexists('identity.sqlite'):
 db=sqlite3.connect('file:identity.sqlite?mode=ro',uri=True);db.execute('pragma trusted_schema=off')
 rows=db.execute('select node,origin from identity limit 3').fetchall();db.close()
 if not rows or any(n!=ticket['nodeId'] or p!=sys.argv[2] for n,p in rows):sys.exit(1)
fd,path=tempfile.mkstemp(prefix='.ticket-',dir='.')
try:
 with os.fdopen(fd,'wb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
 os.replace(path,'enroll.json')
 d=os.open('.',os.O_RDONLY|os.O_DIRECTORY);os.fsync(d);os.close(d)
finally:
 if os.path.exists(path):os.unlink(path)
"""
        self.as_agent(["/usr/bin/python3","-I","-c",code,str(self.data),args.panel],input=raw,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
        env="MMS_AGENT_PANEL="+args.panel+"\n"
        if ca:
            atomic(self.cfg/"ca.pem",ca); env+="MMS_AGENT_CA_FILE=/etc/mmsmanager-agent/ca.pem\n"
        atomic(config,env.encode())
        self.system("restart",UNITS[0]+".service"); self.system("start",UNITS[1]+".service")
        print("TLS verified; enrollment configured. Check Online in Nodes to confirm the first authenticated heartbeat.")

    def recover(self):
        path=self.opt/"pending.json"
        if not path.exists():
            require((self.opt/"runtime-maintenance").exists(),"no interrupted activation")
            if self.label(): self.metadata(self.label(),deep=True)
            with self.fence(True): pass
            print("Cleared interrupted maintenance fence; no version selected or changed.");return
        op=strict_json(trusted_file(path,2048)); old,new=op["old"],op["new"]
        with self.fence((self.opt/"runtime-maintenance").exists()): self._recover(path,op,old,new)

    def _recover(self,path,op,old,new):
        require(self.label() in (old,new),"unknown current generation; manual inspection required")
        self.metadata(new)
        if old:
            a=self.metadata(old,deep=True); b=self.metadata(new)
            require(a["schema"]==b["schema"] and a["protocol"]==b["protocol"],"schema mismatch: manual recovery")
            self.inspect_db(old)
            if a["targets"][self.arch]["runtime"]["sha256"]!=b["targets"][self.arch]["runtime"]["sha256"]:
                require(self.state(UNITS[1])=="inactive","quiesce supervisor before recovering runtime change")
            self.point("current",old)
            if op["restart"]: self.system("restart",UNITS[0]+".service"); self.stable_transport()
        else:
            require(self.state(UNITS[0])=="inactive" and self.state(UNITS[1])=="inactive","quiesce services before recovering interrupted first install")
            self.point("current",None)
        self.point("previous",op["previous"]);path.unlink();syncdir(self.opt); print("Recovered previous version selection. No database or game files rolled back.")

    def uninstall(self,args):
        require(args.confirm,CONFIRM)
        with self.fence(True): self._uninstall(args)

    def _uninstall(self,args):
        require(self.state(UNITS[1])=="inactive","stop games/jobs safely and quiesce the supervisor first; uninstall did not stop it")
        if args.purge_data: require(args.delete_data=="DELETE ALL MMSMANAGER AGENT DATA","separate --delete-data confirmation required")
        require(self.label() is not None,"no managed install")
        for idx,u in enumerate(UNITS):
            require(trusted_file(self.units/(u+".service"),16384)==unit(("transport","runtime")[idx]),"refusing to remove locally modified unit")
        require(trusted_file(self.cli,MiB)==read_regular(Path(__file__).absolute(),MiB),"operator CLI was changed; inspect it locally before removal")
        self.system("stop",UNITS[0]+".service")
        self.system("disable",*(u+".service" for u in UNITS))
        if args.purge_data:
            # Drop privileges. Never recurse as root into an agent-owned directory.
            # Reject nested/bind mounts, including mounts on the data directory itself.
            dirs=[line.split()[4] for line in Path("/proc/self/mountinfo").read_text().splitlines()]
            require(not any(p==str(self.data) or p.startswith(str(self.data)+"/") for p in dirs),"mounted data requires manual review; refusing purge")
            code="""import os,shutil,sys
assert shutil.rmtree.avoids_symlink_attacks
d=os.open(sys.argv[1],os.O_RDONLY|os.O_NOFOLLOW|os.O_DIRECTORY);os.fchdir(d)
for n in os.listdir('.'):
 if os.path.isdir(n) and not os.path.islink(n):shutil.rmtree(n)
 else:os.unlink(n)
os.fsync(d)
"""
            self.as_agent(["/usr/bin/python3","-I","-c",code,str(self.data)])
            self.data.rmdir()
        for u in UNITS: (self.units/(u+".service")).unlink()
        self.system("daemon-reload")
        self.cli.unlink();self.point("current",None);self.point("previous",None)
        # Keep key pin, anti-replay ledger and explicit enrollment config on reinstall.
        for n in ("releases","objects"):
            shutil.rmtree(self.opt/n)
        print("Uninstalled. Service account retained. "+("Operator explicitly purged agent data." if args.purge_data else "Configuration, identity, registry, worlds and backups retained."))


def verify_panel(origin,ca):
    url=urlsplit(origin); ctx=ssl.create_default_context(cadata=ca.decode("ascii")) if ca else ssl.create_default_context()
    ctx.minimum_version=ssl.TLSVersion.TLSv1_2
    con=http.client.HTTPSConnection(url.hostname,url.port or 443,timeout=8,context=ctx)
    try:
        con.request("GET","/api/v1/health",headers={"Accept":"application/json"})
        r=con.getresponse()
        require(r.status==200,"panel health check failed (no redirects followed)")
        body=r.read(16385)
        require(len(body)<=16384 and isinstance(strict_json(body),dict),"unexpected panel health response")
    finally: con.close()


def parser():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root",help="non-root isolated staging only: no user, service or host mutations")
    actions=p.add_subparsers(dest="action",required=True)
    for name in ("install","check","update"):
        q=actions.add_parser(name);q.add_argument("--manifest",type=Path,required=True);q.add_argument("--signature",type=Path,required=True)
        if name=="install":
            q.add_argument("--public-key",type=Path,required=True);q.add_argument("--fingerprint",required=True)
        else:q.set_defaults(public_key=None,fingerprint=None)
        if name!="check": q.add_argument("--confirm",action="store_true")
    for name in ("rollback","recover","uninstall"):
        q=actions.add_parser(name);q.add_argument("--confirm",action="store_true")
        if name=="uninstall":
            q.add_argument("--purge-data",action="store_true");q.add_argument("--delete-data")
    q=actions.add_parser("enroll");q.add_argument("--panel",required=True);q.add_argument("--ca-file",type=Path);q.add_argument("--ticket-file",type=Path)
    for n in ("status","version","doctor"): actions.add_parser(n)
    q=actions.add_parser("logs");q.add_argument("--runtime",action="store_true")
    return p


def main():
    require(sys.version_info>=(3,9),"Python 3.9 or newer is required")
    args=parser().parse_args();os.umask(0o022)
    h=Host(args.root)
    fd=h.lock()
    try:
        action=args.action
        if any((h.opt/n).exists() for n in ("pending.json","runtime-maintenance")) and action not in ("recover","version","status","logs","doctor"):
            raise ValueError("interrupted activation: inspect services and use recover --confirm")
        if action in ("install","update","check"): h.install(args)
        elif action=="enroll": h.enroll(args)
        elif action=="uninstall": h.uninstall(args)
        elif action=="recover": require(args.confirm,CONFIRM);h.recover()
        elif action=="rollback":
            require(args.confirm,CONFIRM)
            old=h.label();other=h.label("previous");require(old and other,"no previous version available")
            h.activate(old,other,h.state(UNITS[0])=="active");print("Previous compatible release selected; no database was restored.")
        elif action in ("version","status","doctor"):
            name=h.label()
            if name:
                m=h.metadata(name)
                print(f"{m['product']} {m['version']} r{m['revision']}; protocol {m['protocol']}; schema {m['schema']}; {h.arch}")
            else: print("No selected release")
            if action!="version":
                for n in UNITS: print(n+": "+h.state(n))
                if (h.opt/"pending.json").exists(): print("Activation interrupted; inspect, then recover --confirm")
            if action=="doctor":
                print("Node:",h.ensure_host());print("glibc:",platform.libc_ver()[1])
                require(name,"no installed release");h.metadata(name,deep=True);h.inspect_db(name)
                cfg=trusted_file(h.cfg/"agent.env",8192).decode().splitlines()
                require(cfg and cfg[0].startswith("MMS_AGENT_PANEL=https://"),"enroll this installation first")
                verify_panel(cfg[0].split("=",1)[1],trusted_file(h.cfg/"ca.pem",256*1024) if "MMS_AGENT_CA_FILE=/etc/mmsmanager-agent/ca.pem" in cfg else None)
                print("Installed files, registry compatibility, TLS and panel health verified; see Nodes for authenticated status.")
        elif action=="logs":
            require(not h.test,"no journal in staged root")
            sp.run(["/usr/bin/journalctl","--no-pager","-n","80","-u",UNITS[1 if args.runtime else 0]+".service"],env=ENV,check=True)
    finally: os.close(fd)


if __name__=="__main__":
    try: main()
    except (OSError,ValueError,TypeError,KeyError,sp.SubprocessError,tarfile.TarError,sqlite3.Error,EOFError) as e:
        # Never print ticket contents, argv of privileged child helpers, or manifest bytes.
        msg=("system dependency, identity binding or service operation failed; run doctor/status/logs" if isinstance(e,sp.SubprocessError) else str(e))
        print("mms-agentctl: "+msg,file=sys.stderr);sys.exit(1)
