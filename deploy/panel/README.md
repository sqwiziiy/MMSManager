# Install the MMSManager panel on Linux

This installs a **controller** (WebUI + API). It can start with zero nodes and needs **no Java**. All new games run on [separately enrolled game nodes](../agent/README.md); the agent and its supervisor can live on the same machine as the controller using separate service identities and private state. Neither installer configures a reverse proxy, TLS certificates, DNS or a firewall.

## Requirements

- Use a native **Linux/glibc** build that matches the target's architecture and native-library ABI. **Debian 13 x86-64** is the native QA reference for the accepted panel candidate, including systemd and reboot. The installer also has an aarch64/ARM64 target, but native ARM64 and other distributions were not validated in that run. Do not copy an x86-64 package onto ARM, use a musl build, or assume native-library compatibility across distributions.
- On the target: booted systemd, glibc ≥2.34, Node.js **24** at `/usr/bin/node`, Python 3.9+ at `/usr/bin/python3`, systemctl, useradd and nologin. Use the distribution's supported provisioning process. The installer does not install system packages or Java. A build host additionally needs pnpm ≥10.26, the frozen workspace dependencies, and any build tools those dependencies require. Use a disposable clean checkout and build for the same OS/ABI as the target.
- On each game node, provision compatible Java and disk space for games and archives. See [world storage requirements](../../docs/backup-recovery.md#world-trash). The controller only needs space for panel state, the staged application and offline backups. Real systemd/reboot results apply to the accepted Debian candidate tested by its owner, not to an arbitrary rebuilt archive. Physical LAN/WAN was not validated.

## Build a local candidate

Verify the source and lockfile against the release/candidate you intend to use. For a supplied Git bundle and patch, verify the checksums and expected Git tree in their delivery instructions first. In the clean checkout, as the **unprivileged** build user:

```sh
python3 deploy/panel/package.py --out "$PWD/panel.tar.gz"
sha256sum panel.tar.gz
```

Choose a **new output file**; it is not overwritten. The packer rebuilds generated output, runs the frozen pnpm install and production build, and assembles the compiled API/WebUI, migrations, production dependencies and notices. No pnpm, Git, compiler, or network download belongs in the root installation step. Record the SHA-256 from the trusted build and transmit it independently of the artifact. Recomputing a hash from an unverified download does not identify its publisher. The local artifact is not a signed public release.

The optional, manually dispatched **Prepare controller artifacts (unsigned)** workflow builds only the controller on each configured native runner and uploads QA artifacts; it never creates a tag, release or change on a host. Game-node artifacts have a different workflow and trust procedure. Do not treat a checksum inside the same download as independent verification.

For an isolated pre-install check, run as a **regular user** on the matching target, with the trusted digest from the builder:

```sh
python3 -I deploy/panel/test_release.py --artifact ./panel.tar.gz --sha256 "$SHA"
```

This boots the extracted controller on loopback with fresh private state and no Java in PATH, exercises first setup and authenticated deployment discovery, and shuts down its own child. It does not install an OS account or touch systemd.

## Install

Obtain the **reviewed installer code separately from the archive**. The following commands assume the operator placed a copy of the reviewed deployment tool in `/opt/mmsmanager-operator/deploy`. This is a separate, root-owned tool location, not the application state. Preserve the relative layout of `deploy/panel/` and `deploy/agent/mms-agentctl.py`, which provides the shared archive verifier. Verify the copied tool, templates and imported Python modules against the approved source; they and every parent directory must be protected against unprivileged writes. **Never run sudo from the mutable build checkout or a directory in /tmp or a user's home.** Python isolated mode is not protection against a modified sibling module.

```sh
CTL=/opt/mmsmanager-operator/deploy/panel/panelctl.py
ARTIFACT=/absolute/path/to/panel.tar.gz
# Set SHA to the 64 lowercase hex characters saved from your verified build.
sudo /usr/bin/python3 -I "$CTL" --help
sudo /usr/bin/python3 -I "$CTL" preflight
sudo /usr/bin/python3 -I "$CTL" install --artifact "$ARTIFACT" --sha256 "$SHA" --confirm
```

The service is `mmsmanager-panel.service`. It runs as `mmsmanager-panel`, **not** root or your login account. Application releases live under `/opt/mmsmanager-panel`, configuration in `/etc/mmsmanager-panel`, private panel state in `/var/lib/mmsmanager-panel`. It does not create games/import directories. Java, world files, game backups and the supervisor remain on each node. A controller package excludes the executable supervisor, world filesystem helper and agent transport. Shared API modules remain in its dependency graph; the packaged entrypoint pins controller mode. An unrelated service or pre-existing installation is not an update candidate.

The default endpoint is **http://127.0.0.1:4174**. To select a different local port at install time, add `--port 4180`. To publish behind a separately configured reverse proxy, provide the exact external origin such as `--origin https://panel.example.org`; the API remains on loopback. Preserve Host/Origin and both agent WebSocket upgrades as described in the [proxy guide](../README.md). Do not expose Vite, add a catch-all origin or disable TLS verification.

## First setup

Installation enables the unit for future boots but **does not start it**. First confirm the chosen origin and data directory belong to this isolated installation. Then start and check the service locally; no reboot is required:

```sh
sudo systemctl start mmsmanager-panel.service
systemctl status mmsmanager-panel.service
journalctl -u mmsmanager-panel.service -b
```

On fresh state the startup journal reports the **actual path** to the private setup key, never the key. For the installer-managed service the following read-only command also prints the location, even after the one-time token has been consumed. For a manually configured service, use **its** startup journal or foreground terminal: its `MMSMANAGER_DATA_DIR`, XDG state directory, working directory and service user can differ. The anonymous browser does not need your filesystem layout. Read the file only in a private terminal:

```sh
TOKEN_PATH=$(sudo /usr/bin/python3 -I "$CTL" bootstrap-location) &&
  sudo -u mmsmanager-panel -- /usr/bin/cat -- "$TOKEN_PATH"
```

Open `/setup` at the configured origin. Enter the short-lived, single-use key and create the first administrator; there is no default password. Do not include the key in screenshots, shell arguments, reports or artifacts. [Enroll a game node](../agent/README.md#install--enroll), wait for its Online heartbeat, then try a **disposable** game on that node. Import roots belong to the node, not to the WebUI. Never recursively change ownership of existing worlds or a user's home to make them accessible.

## Moving from alpha.3

An installation already using only registered agents keeps its node IDs, credentials, supervisor state, ports, worlds and backups. Do **not** reinstall or re-enroll a working node merely to change the panel. Keep a consistent private backup of the existing panel DB/config (including node identities and grants). For a managed package update use the reviewed new operator tool; it recognizes only the exact prior managed unit/configuration in addition to the current ones. It does not adopt a custom systemd unit or rewrite a signed Agent package.

If the panel database has local games or unfinished local operations, the node-first preflight refuses activation. Do **not** delete rows, rename a live database or point an agent at the panel state. Preserve the old working installation and use the [offline migration](../../docs/node-migration.ru.md) on isolated copies. Where supported, a **source** panel can run the original, not handed-off DB in explicit `MMSMANAGER_PANEL_MODE=legacy-local`; the new **packaged controller** rejects that setting. Do not start both managers for an instance. A migration failure is not permission to skip installer ledger checks.

## Maintenance

1. Build the new candidate **before** the maintenance window. Save its trusted SHA-256 and preserve the previous candidate. Back up the configuration and **all** offline panel/game data to private, verified storage independent of the service account. For remote nodes, back up their own state on those nodes.
2. Pause schedules, stop local games normally, verify they are actually stopped, and wait for imports, backups and recovery operations to finish. Disconnect maintenance clients. Do not assume that a lost WebUI connection stopped a JVM. Stop the service and verify no leftover process of this service account is still running.
3. Use the same reviewed operator tool and the candidate's digest:

```sh
sudo systemctl stop mmsmanager-panel.service
sudo /usr/bin/python3 -I "$CTL" status
sudo /usr/bin/python3 -I "$CTL" update --artifact "$ARTIFACT" --sha256 "$SHA" --confirm
```

The service's private data and its configuration are not files in the release tree. The candidate must match both installed SQL migration ledgers exactly. An existing installation's database must be present. New schema migrations, a manually altered ledger or a missing database are refused; this tool does **not** upgrade between arbitrary alpha revisions. Use a separately reviewed migration on an isolated copy for such a transition. A consistent verified SQLite snapshot is distinct from a backup of games, archives or configuration. **Do not blindly switch the binary back after a migration**. On ambiguity, leave the panel stopped, preserve both release generations, backup and state, and follow [update and recovery guidance](../../docs/updating.md). Never discard a WAL, remove a marker, or start two panels against the same directory to force an update through.

For a port or origin change, stop the panel as above and use the explicit reconfiguration action (for example below). Supply the origin your browser and agents actually use; configure the external proxy separately. Reconfiguration does not modify a game port or remote-node configuration.

```sh
sudo /usr/bin/python3 -I "$CTL" reconfigure --port 4180 --origin https://panel.example.org --confirm
```

For an ordinary start/stop after a completed maintenance operation, use `sudo systemctl start mmsmanager-panel.service` / `sudo systemctl stop mmsmanager-panel.service`. Check the status, health, sign-in, a disposable node game, backups and node heartbeat before resuming schedules. An identical verified `install` is a no-op, not an update or a restart. To remove an installation, first quiesce games and jobs and stop the unit, then:

```sh
sudo /usr/bin/python3 -I "$CTL" uninstall --confirm
```

There is no game-data purge command. Keep the service identity and preserved state private. Removing this panel does not uninstall a separate agent, revoke its credentials or erase backups. To run without systemd, see the [manual foreground procedure](../../docs/installation.md#build-and-run-locally); never share live state between two instances.


## Interrupted maintenance

A maintenance marker in `/etc/mmsmanager-panel` prevents systemd from starting the panel on an ambiguous partial change. A first installation can leave a newly reserved account/configuration even if the package's native preactivation check subsequently fails. For either case keep the service stopped and do not adopt an unrelated directory or recreate SQLite.

1. Inspect `systemctl cat mmsmanager-panel.service`, the status, and the private installation receipt in `/etc/mmsmanager-panel/installation.json`. These describe the expected unit, settings and release. A missing unit is normal after a **completed** uninstall.
2. Compare the receipt's active digest with the `current` link under `/opt/mmsmanager-panel`, your separately verified package and the intended change. Inspect the offline data tree and verified snapshot under `/var/lib/mmsmanager-panel/installer-snapshots`. Retain the old release, logs and an independent offline copy of state/config before any repair. Do not copy snapshots or setup secrets into a public report.
3. If unit, settings, release or database compatibility differs from the intended state, leave the fence in place. Resolve the specific discrepancy or restore a known **matching** application/configuration/database/game backup together under operator supervision. If the marker is the only discrepancy and the whole installation has been verified, an administrator can clear it deliberately before a controlled start. Do not delete the marker simply to make the unit boot.
