"""Private Linux dirfd helper. No shell, arbitrary commands, or client paths.
Directory handles stay pinned across walks; renameat2 never replaces an existing
entry. A verified sibling copy must exist before removal of any original bytes.
"""
import contextlib
import ctypes
import errno
import hashlib
import json
import os
import signal
import stat
import sys
import uuid


DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
libc = ctypes.CDLL(None, use_errno=True)
def require(ok):
    if not ok:
        raise ValueError("identity or manifest mismatch")

def ident(st):
    return f"{st.st_dev}:{st.st_ino}"

def version(st):
    return (ident(st), st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_nlink)

def mount(fd):
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
        return next(line.strip() for line in info if line.startswith("mnt_id:"))

@contextlib.contextmanager
def opened(name, flags, parent=None, mode=0o600):
    fd = os.open(name, flags, mode, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)

def leaf(s):
    require(isinstance(s, str) and s not in ("", ".", "..") and "/" not in s and "\\" not in s)
    return s

def parent_fd(path, stack):
    require(os.path.isabs(path) and os.path.normpath(path) == path)
    fd = stack.enter_context(opened("/", DIR))
    for segment in filter(None, path.split("/")):
        fd = stack.enter_context(opened(leaf(segment), DIR, fd))
    return fd

def names(fd, limit):
    result = set()
    with os.scandir(fd) as entries:
        for entry in entries:
            result.add(entry.name)
            require(len(result) <= limit)
    return result

def status(fd, name):
    try:
        return os.stat(leaf(name), dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None

def rename(s, name, d, new):
    # All four operands are pinned directory descriptors or validated leaves.
    if libc.renameat2(s, os.fsencode(leaf(name)), d, os.fsencode(leaf(new)), 1) != 0:
        n = ctypes.get_errno()
        raise OSError(n, os.strerror(n))
    os.fsync(s)
    os.fsync(d)

def publish(fd, dest, name):
    if libc.linkat(fd, b"", dest, os.fsencode(leaf(name)), 4096) != 0:
        cause = ctypes.get_errno()
        if cause not in (errno.ENOENT, errno.EPERM):
            raise OSError(cause, "linkat")
        # Unprivileged Linux fallback for AT_EMPTY_PATH.
        if libc.linkat(-100, os.fsencode(f"/proc/self/fd/{fd}"), dest, os.fsencode(name), 1024) != 0:
            raise OSError(ctypes.get_errno(), "linkat")

def run(q, stack):
    require(libc.prctl(1, signal.SIGKILL, 0, 0, 0) == 0 and os.getppid() == q["parent"])
    action = q["action"]
    keep_private = action in ("lifecycle-check", "lifecycle-clean")
    if keep_private:
        action = "clean" if action == "lifecycle-clean" else "check"
    clean_prefix = ".discard-"
    if action == "backup-clean":
        action = "clean"
        token = str(uuid.UUID(q["operation"]))
        clean_prefix = ".mmsmanager-discard-" + token + "-"
    root = parent_fd(q["dir"], stack)
    if q.get("anchorDir"):
        require(mount(root) == mount(parent_fd(q["anchorDir"], stack)))
    if q.get("private"):
        rstat = os.fstat(root)
        require(rstat.st_uid == os.geteuid() and rstat.st_mode & 0o077 == 0)
    if q.get("rootIdentity"):
        require(ident(os.fstat(root)) == q["rootIdentity"])
    def child(fd, name):
        return stack.enter_context(opened(leaf(name), DIR, fd))
    def private(fd):
        st = os.fstat(fd)
        require(st.st_uid == os.geteuid() and st.st_mode & 0o077 == 0)
    if action == "setup":
        for segment in q["segments"]:
            try:
                os.mkdir(leaf(segment), 0o700, dir_fd=root)
                os.fsync(root)
            except FileExistsError:
                if segment == q.get("exclusive"):
                    raise
            root = child(root, segment)
            private(root)
        return ident(os.fstat(root))
    n = leaf(q["name"])
    st = status(root, n)
    if action == "recovery-list":
        with opened(n, DIR, root) as folder:
            require(mount(folder) == mount(root))
            private(folder)
            out = names(folder, 16)
            require(all(str(uuid.UUID(v)) == v for v in out))
            return sorted(out)
    if action == "identity":
        if not st:
            return ""
        require(stat.S_ISDIR(st.st_mode))
        return ident(st)
    if action == "probe":
        # Probe the exact primitives on each actual mount BEFORE any intent.
        # These are empty private inodes; no user path can be replaced.
        private(root)
        probe = ".probe-" + str(uuid.uuid4())
        moved = probe + "-moved"
        with opened(".", os.O_TMPFILE | os.O_RDWR, root) as f:
            publish(f, root, probe)
            try:
                rename(root, probe, root, moved)
                require(ident(os.fstat(f)) == ident(os.stat(moved, dir_fd=root, follow_symlinks=False)))
            finally:
                for p in (probe, moved):
                    probe_stat = status(root, p)
                    if probe_stat and ident(probe_stat) == ident(os.fstat(f)):
                        os.unlink(p, dir_fd=root)
                os.fsync(root)
        return ""
    if action == "space":
        free = os.fstatvfs(root)
        if free.f_bavail * free.f_frsize < q["bytes"] + 1024 * 1024:
            raise OSError(errno.ENOSPC, "insufficient space")
        return ""
    if action == "mkdir":
        os.mkdir(n, 0o700, dir_fd=root)
        os.fsync(root)
        return ident(os.stat(n, dir_fd=root, follow_symlinks=False))
    if action == "aliases":
        wanted = set(q["folded"])
        import unicodedata
        return [v for v in names(root, 250000) if unicodedata.normalize("NFKC", v).casefold() in wanted]
    core_file = action == "move-core" and q.get("directory") is False
    require(st and ident(st) == q["identity"] and
            ((stat.S_ISREG(st.st_mode) and st.st_nlink == 1) if core_file else stat.S_ISDIR(st.st_mode)))
    if action in ("move", "move-core"):
        to = parent_fd(q["toDir"], stack)
        require(ident(os.fstat(to)) == q["toRootIdentity"])
        require(mount(root) == mount(to))
        rename(root, n, to, q["toName"])
        require(ident(os.stat(q["toName"], dir_fd=to, follow_symlinks=False)) == ident(st))
        return ""
    base = child(root, n)
    require(ident(os.fstat(base)) == ident(st) and mount(base) == mount(root))
    if action in ("recovery-scan", "recovery-size"):
        size_only=action == "recovery-size"
        result = [{"path":"","kind":"directory","sizeBytes":0,"sha256":None}]
        def scan(fd, prefix):
            initial = os.fstat(fd)
            for name in sorted(names(fd, 512)):
                leaf(name)
                path = (prefix + "/" if prefix else "") + name
                require(len(path) <= 1024 and len(result) < 512 and len(prefix.split("/")) < 48)
                before = os.stat(name, dir_fd=fd, follow_symlinks=False)
                is_dir = stat.S_ISDIR(before.st_mode)
                require(is_dir or (stat.S_ISREG(before.st_mode) and before.st_nlink == 1))
                with opened(name, DIR if is_dir else FILE, fd) as f:
                    require(version(before) == version(os.fstat(f)) and mount(fd) == mount(f))
                    h = hashlib.sha256()
                    if not is_dir and not size_only:
                        while True:
                            chunk = os.read(f, 256*1024)
                            if not chunk:
                                break
                            h.update(chunk)
                    result.append({"path":path,"kind":"directory" if is_dir else "file","sizeBytes":0 if is_dir else before.st_size,"sha256":None if is_dir else h.hexdigest()})
                    if is_dir:
                        scan(f, path)
                    require(version(before) == version(os.fstat(f)) == version(os.stat(name, dir_fd=fd, follow_symlinks=False)))
            require(version(initial) == version(os.fstat(fd)))
        scan(base, "")
        if size_only:
            return sum(e["sizeBytes"] for e in result)
        require(len(json.dumps(result)) < 60000)
        return result
    expected = q["entries"]
    children = {}
    for entry in expected:
        p = entry["path"]
        if not p:
            continue
        parts = p.rsplit("/", 1)
        prefix, entryname = ("", parts[0]) if len(parts) == 1 else parts
        children.setdefault(prefix, set()).add(leaf(entryname))
    specs = {e["path"]:e for e in expected}
    require(len(specs) == len(expected) and specs[""]["kind"] == "directory")
    target = tmp = None
    if action == "copy":
        tmp = parent_fd(q["toDir"], stack)
        private(tmp)
        require(ident(os.fstat(tmp)) == q["toRootIdentity"])
        target = child(tmp, q["toName"])
        require(ident(os.fstat(target)) == q["toIdentity"] and mount(tmp) == mount(target))
    def readfile(pfd, name, e, output=None):
        with opened(name, FILE, pfd) as f:
            before = os.fstat(f)
            require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_size == e["sizeBytes"] and mount(f) == mount(pfd))
            h = hashlib.sha256()
            remaining = before.st_size
            while remaining:
                b = os.read(f, min(256*1024, remaining))
                require(bool(b))
                remaining -= len(b)
                h.update(b)
                if output is not None:
                    v = memoryview(b)
                    while v:
                        k = os.write(output, v)
                        require(k > 0)
                        v = v[k:]
            require(h.hexdigest() == e["sha256"] and version(before) == version(os.fstat(f))
                    and version(before) == version(os.stat(name, dir_fd=pfd, follow_symlinks=False)))
    def ticket(path):
        return clean_prefix + hashlib.sha256(path.encode("utf-8")).hexdigest()
    if action == "clean":
        private(root)
        known = {ticket(p):p for p, e in specs.items() if e["kind"] == "file"}
        for held in names(root, 250000):
            if held.startswith(clean_prefix):
                require(held in known)
                readfile(root, held, specs[known[held]])
                os.unlink(held, dir_fd=root)
                os.fsync(root)
    def walk(fd, path, out=None):
        initial = os.fstat(fd)
        want = children.get(path, set())
        have = names(fd, len(want) + (1 if keep_private and not path else 0))
        if keep_private and not path and ".mmsmanager" in have:
            # Retain this private directory under the same immutably held instance. Never descend into it.
            with opened(".mmsmanager", DIR, fd) as kept:
                require(mount(kept) == mount(fd))
            have.remove(".mmsmanager")
        require(have <= want if action == "clean" else have == want)
        if out is not None:
            require(names(out, len(want)) <= want)
        for name in sorted(have):
            key = path + "/" + name if path else name
            e = specs[key]
            if e["kind"] == "directory":
                initial_child = os.stat(name, dir_fd=fd, follow_symlinks=False)
                with opened(name, DIR, fd) as sub:
                    require(ident(os.fstat(sub)) == ident(initial_child) and mount(sub) == mount(fd))
                    if out is not None:
                        if not status(out, name):
                            os.mkdir(name, 0o700, dir_fd=out)
                        with opened(name, DIR, out) as dest:
                            require(mount(dest) == mount(out))
                            walk(sub, key, dest)
                    else:
                        walk(sub, key)
                    require(ident(os.stat(name, dir_fd=fd, follow_symlinks=False)) == ident(initial_child))
                if action == "clean":
                    os.rmdir(name, dir_fd=fd)
            elif e["kind"] == "file":
                if out is None or status(out, name):
                    readfile(fd, name, e)
                    if out is not None:
                        readfile(out, name, e)
                else:
                    # Anonymous inode: even SIGKILL or ENOSPC cannot leave
                    # unjournaled world bytes alongside the visible payload.
                    with opened(".", os.O_TMPFILE | os.O_RDWR, out) as dest:
                        readfile(fd, name, e, dest)
                        os.fsync(dest)
                        publish(dest, out, name)
                        os.fsync(out)
                if action == "clean":
                    # Never unlink a leaf via its former world pathname after
                    # checking it: capture it no-replace into exclusive private
                    # custody, recheck bytes there, then unlink only that ticket.
                    held = ticket(key)
                    rename(fd, name, root, held)
                    readfile(root, held, e)
                    os.unlink(held, dir_fd=root)
                    os.fsync(root)
            else:
                raise ValueError("unsupported entry")
        if action == "clean":
            os.fsync(fd)
        else:
            require(version(initial) == version(os.fstat(fd)))
        if out is not None:
            os.fsync(out)
    require(action in ("check", "clean", "copy"))
    walk(base, "", target)
    require(ident(os.stat(n, dir_fd=root, follow_symlinks=False)) == ident(st))
    if action == "clean":
        if not (keep_private and names(base, 1) == {".mmsmanager"}):
            os.rmdir(n, dir_fd=root)
        os.fsync(root)
    return ""

try:
    with contextlib.ExitStack() as stack:
        print(json.dumps({"value":run(json.load(sys.stdin), stack)}))
except Exception as ex:
    print(json.dumps({"error":errno.errorcode.get(getattr(ex,"errno",None), "UNSAFE")}))
    sys.exit(1)
