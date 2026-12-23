#!/usr/bin/env python3
"""Boot a verified controller archive in an unprivileged private loopback fixture; no real services."""
import argparse
import hashlib
import http.client
import json
import os
import secrets
import shutil
import socket
import sqlite3
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import artifact as a


def smoke(archive, sha):
    a.require(os.geteuid() != 0, "use a regular QA account")
    node = shutil.which("node")
    a.require(node and sp.check_output([node, "--version"], text=True).startswith("v24."), "use Node 24")
    with tempfile.TemporaryDirectory(prefix="mms-controller-smoke-") as tmp:
        base = Path(tmp)
        stage, data = base / "code", base / "custom-panel-state"
        stage.mkdir(); data.mkdir(mode=0o700)
        a.verify_unpack(archive, sha, stage)
        with socket.socket() as reserve:
            reserve.bind(("127.0.0.1", 0))
            port = reserve.getsockname()[1]
        origin = f"http://127.0.0.1:{port}"
        args = [node, "--no-global-search-paths", str(stage / a.ENTRY)]
        # No Java in PATH and no inherited credentials, env overrides or proxies.
        env = {"HOME": str(base), "PATH": str(base / "empty-path"), "MMSMANAGER_API_PORT":str(port),
               "MMSMANAGER_WEB_ORIGIN":origin, "MMSMANAGER_DATA_DIR":str(data), "MMSMANAGER_SERVE_WEB":"true"}
        denied = sp.run(args, cwd=stage, env={**env, "MMSMANAGER_PANEL_MODE":"legacy-local"},
                        capture_output=True, timeout=10)
        a.require(denied.returncode != 0 and b"controller-only" in denied.stderr and not list(data.iterdir()),
                  "packaged entry allowed legacy mode or changed state before refusing it")
        with (base / "output").open("w+b") as output:
            proc = sp.Popen(args, cwd=stage, env=env, stdout=output, stderr=sp.STDOUT)
            def request(path, method="GET", body=None, cookie=None):
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    headers = {"Origin": origin}
                    if body is not None: headers["Content-Type"] = "application/json"
                    if cookie: headers["Cookie"] = cookie
                    c.request(method, path, body=None if body is None else json.dumps(body), headers=headers)
                    r = c.getresponse()
                    return r.status, r.headers, r.read(1 << 20)
                finally:
                    c.close()
            try:
                deadline = time.monotonic() + 30
                while proc.poll() is None and time.monotonic() < deadline:
                    try:
                        status, _, info = request("/api/v1/health")
                    except OSError:
                        time.sleep(.1)
                        continue
                    if status == 200 and json.loads(info)["setupRequired"]: break
                else: raise RuntimeError("packaged API did not become ready")
                path = data / "bootstrap-token"
                a.require(path.exists() and str(path).encode() not in info and path.read_bytes().strip() not in info,
                          "missing local bootstrap path or private setup information in health response")
                root, _, html = request("/")
                a.require(root == 200 and b"<html" in html.lower(), "packaged WebUI missing")
                status, _, _ = request("/api/v1/deployment")
                a.require(status == 401, "anonymous deployment details must not be public")
                pwd = secrets.token_urlsafe(27)
                status, headers, _ = request("/api/v1/auth/setup", "POST", {"username":"qaoperator", "displayName":"QA",
                     "token":path.read_text().strip(), "password":pwd, "confirmPassword":pwd})
                a.require(status == 201 and not path.exists(), "isolated first-admin setup failed")
                cookie = "; ".join(c.split(";",1)[0] for c in headers.get_all("Set-Cookie", []))
                status, _, result = request("/api/v1/deployment", cookie=cookie)
                a.require(status == 200 and json.loads(result) == {"mode":"controller", "localRuntime":False},
                          "invalid installed deployment contract")
                a.require(not (data/"servers").exists() and not (data/"imports").exists(),
                          "control plane initialized game roots")
            finally:
                if proc.poll() is None: proc.terminate()
                try: code = proc.wait(timeout=15)
                except sp.TimeoutExpired:
                    proc.kill(); proc.wait()
                    raise RuntimeError("QA child failed to shut down")
            a.require(code == 0, "controller did not exit cleanly")
        # A tiny old SQLite fixture with one locally owned registration. The
        # service must detect it before running migrations or creating auth.
        old = base / "legacy-state"; old.mkdir(mode=0o700)
        db_path = old / "mmsmanager.sqlite"
        c = sqlite3.connect(db_path)
        try:
            c.execute("CREATE TABLE local_servers(id TEXT PRIMARY KEY)")
            c.execute("INSERT INTO local_servers VALUES (?)", ("fixture-owned",))
            c.commit()
        finally: c.close()
        db_path.chmod(0o600)
        digest = hashlib.sha256(db_path.read_bytes()).digest()
        rejected = sp.run(args, cwd=stage, env={**env, "MMSMANAGER_DATA_DIR": str(old)},
                          capture_output=True, timeout=15)
        a.require(rejected.returncode != 0 and b"legacy-local" in rejected.stderr,
                  "legacy directory did not fail before starting the controller")
        a.require(hashlib.sha256(db_path.read_bytes()).digest() == digest and list(old.iterdir()) == [db_path],
                  "rejected legacy registration was modified or new state was created")
    print("PASS native controller archive, no Java in PATH, real loopback WebUI/API, private bootstrap, admin setup, authenticated role, no game roots, denied legacy override, byte-identical rejected legacy DB and graceful shutdown.")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--artifact", type=Path, required=True)
    p.add_argument("--sha256", required=True, help="trusted build digest")
    opts = p.parse_args()
    smoke(opts.artifact.resolve(strict=True), opts.sha256)
