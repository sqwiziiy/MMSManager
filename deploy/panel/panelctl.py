#!/usr/bin/env python3
"""Operate a locally verified MMSManager panel on a systemd Linux host. Never installs the Agent."""
import argparse
import os
import stat
import subprocess as sp
import sys
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent


def trusted_bootstrap():
    if os.geteuid() != 0:
        return
    if not sys.flags.isolated:
        sys.exit("run the trusted operator script with /usr/bin/python3 -I")
    # Python imports from this explicitly selected, operator-reviewed root-owned checkout.
    for p in (HERE, *HERE.parents, *(HERE / n for n in ("panelctl.py", "artifact.py", "host.py", "lifecycle.py", "state_copy.py", "mmsmanager-panel.service")),
              HERE.parent / "agent", HERE.parent / "agent/mms-agentctl.py"):
        s = p.lstat()
        if s.st_uid or (s.st_mode & 0o022) or not (stat.S_ISDIR(s.st_mode) or stat.S_ISREG(s.st_mode)):
            sys.exit("installer source/parent is not root-owned and protected: " + str(p))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for name in ("preflight", "install", "status", "bootstrap-location", "reconfigure", "update", "uninstall"):
        p = sub.add_parser(name)
        if name in ("install", "update"):
            p.add_argument("--artifact", type=Path, required=True, help="locally built native tar.gz")
            p.add_argument("--sha256", required=True, help="trusted digest supplied by the operator")
        if name in ("install", "reconfigure", "preflight"):
            p.add_argument("--port", type=int)
            p.add_argument("--origin", help="exact canonical HTTPS origin, or local HTTP")
        if name not in ("status", "preflight", "bootstrap-location"):
            p.add_argument("--confirm", required=True, action="store_true", help="explicit local change approval")
    args = parser.parse_args()
    trusted_bootstrap()
    sys.path.insert(0, str(HERE))
    from host import Host
    from lifecycle import perform
    try:
        if os.geteuid() != 0:
            sys.exit("host inspection and lifecycle commands require an administrator; build as a separate unprivileged user")
        os.umask(0o022)
        h = Host(); h.preflight()
        if args.action in ("status", "preflight", "bootstrap-location"):
            perform(h, args.action, port=getattr(args, "port", None), origin=getattr(args, "origin", None))
        else:
            with h.lock():
                perform(h, args.action, getattr(args, "artifact", None), getattr(args, "sha256", None),
                        getattr(args, "port", None), getattr(args, "origin", None))
    except sp.CalledProcessError as e:
        sys.exit(f"preparation or system operation failed (exit {e.returncode}); inspect status and journal; no automatic DB rollback")
    except (OSError, ValueError, KeyError, TypeError, sp.SubprocessError) as e:
        sys.exit("panelctl stopped: " + str(e))


if __name__ == "__main__":
    main()
