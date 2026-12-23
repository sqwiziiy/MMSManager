# MMSManager Agent: Linux operator guide

The two services run as **mmsmanager-agent**, not as root. The panel cannot install software, alter systemd, launch an updater or run a root shell. Only a local operator can activate a signed revision. The controller is a separate package. Enroll a node even on a single machine if it should run games. Existing registered nodes retain their keys, node/server IDs, game directories and backup locations; a panel upgrade is not an instruction to re-enroll or relocate them.

## Before installing

- Linux x86_64 or aarch64 (ARM64), glibc **2.34+**, systemd, Python **3.9+**, OpenSSL 3 and Node.js **24 LTS at /usr/bin/node**. Use distribution/vendor packages trusted by your operator. Intended for current Arch Linux/CachyOS, Debian 12+ and Ubuntu 22.04+ with those dependencies. No claim of testing every distribution. No Git, pnpm, TypeScript build, Docker, incoming management port or change to Java is required on a node. Install a game-compatible Java separately only if you intend to run Minecraft.
- Obtain the audited bootstrap script **independently** (trusted checkout/independently authenticated distribution). An unverified script can compromise the host before checking any signature. Do not pipe a downloaded script into sudo. Use an independently verified **SHA-256 of DER SubjectPublicKeyInfo** for the release signing key, not the hash of the PEM text or a fingerprint learned from the same untrusted download. Project does not yet ship a production signing key or release URL.
- Place the signed UTF-8 manifest, detached raw Ed25519 signature, and its two **native** tar.gz files together. Relocate them freely before installation. Load the publisher key from a separately trusted location; later operations use the local pinned key. An already configured installation will not be silently repinned.
- A manually deployed old service or unknown service account is not silently adopted. Stop games/jobs, take a **verified** backup with the app offline, and manually inspect/reconcile service definitions, private state ownership and the server identity before migration. Never delete or overwrite a live database to satisfy a prerequisite.

## Install & enroll

Example paths are placeholders; the fingerprint must be from the trusted signing authority.

```sh
sudo /usr/bin/python3 -I /trusted/bootstrap/mms-agentctl.py install \
  --public-key /trusted/keys/release.pub --fingerprint YOUR_TRUSTED_64_HEX_SPKI_SHA256 \
  --manifest /media/release/manifest.json --signature /media/release/manifest.sig --confirm
chmod 600 /private/path/enroll.json
sudo mms-agentctl enroll --panel https://panel.example --ticket-file /private/path/enroll.json
# Private panel CA: append --ca-file /trusted/panel-ca.pem to enroll.
sudo mms-agentctl version
sudo mms-agentctl status
sudo mms-agentctl doctor
sudo mms-agentctl logs                 # transport journal, last 80 entries
sudo mms-agentctl logs --runtime       # supervisor journal
```

Generate a short-lived ticket in **Nodes**. Omitting `--ticket-file` prompts for the **whole JSON** with terminal echo off. The payload is never passed in argv, a URL or ordinary diagnostic logs. The ticket file must be a single-link regular file, owner-only and owned by the operator. Deliver it securely and remove your source copy after registration; it contains a short-lived **one-time** secret. Never paste the ticket into a shell command. The enrollment command first checks the panel health endpoint with hostname/certificate verification. No HTTP, redirect fallback, TLS disable switch or URL credentials. An **Online** heartbeat in Nodes confirms actual registration; command success alone means the ticket was securely staged and systemd was asked to start the services. A revoked identity must be dealt with explicitly; enrollment does not rebind an existing node to another panel or ID.

## Layout and responsibilities

| Path | Owner / purpose |
| --- | --- |
| /usr/local/bin/mms-agentctl | root operator tool; not callable as root by the daemon |
| /opt/mmsmanager-agent/{current,previous,releases,objects,accepted} | root release generations, content-addressed binaries, SHA receipts and revision replay floor |
| /etc/mmsmanager-agent/ | root TLS settings, optional public CA, pinned release public key; not writable by the service |
| /var/lib/mmsmanager-agent/identity.sqlite, enroll.json | restricted service identity and registration; outside game directories |
| /var/lib/mmsmanager-agent/runtime/ | private service registry, worlds, history, file spool, trash and backups |
| mmsmanager-agent.service | outbound network transport; may restart without restarting the supervisor |
| mmsmanager-agent-runtime.service | game supervisor, local IPC only; never stopped/restarted by an update |

The two processes use the same dedicated UID because the established on-node runtime/identity/IPC protocol checks ownership. They are lifecycle-isolated, **not mutually distrustful security identities**. A game or native mod running as this same account must be trusted: Unix owner permissions alone do not sandbox it from that account’s credentials. Do not use this deployment to host untrusted tenant code. All release and systemd files remain outside that UID's write access. The unit `PrivateDevices=true` is intentional; hardware-specific Java workloads may need a separately reviewed local customization. Other users' state, Java and server processes are not adopted.

## Check, update, rollback

```sh
sudo mms-agentctl check --manifest /media/new/manifest.json --signature /media/new/manifest.sig
sudo mms-agentctl update --manifest /media/new/manifest.json --signature /media/new/manifest.sig --confirm
sudo mms-agentctl rollback --confirm
```

No automatic fetch, install, reboot or forced update. A signed version is a package version plus a **monotonic revision**. The app version does not change just to label a build. Raw signed-manifest bytes bind the revision: a revision may not be reused for a different manifest. `check` verifies the manifest against the pin and compares revisions/platform; `update` also verifies each size and SHA-256, snapshots verified streams, bounds decompression, regenerates only internal module links, checks every component, tests native dependencies as the service UID, and checks the ordered Drizzle migration SHA-256/timestamp pairs before activation. First-stage verification failures never switch the current pointer. All unknown protocol/schema transitions fail closed; this updater does not perform database migrations. Data-model changes outside the migration ledger require a new explicit compatibility contract; release signing is a trusted maintainer decision, not a proof of behavioral compatibility.

Transport-only update keeps the existing supervisor and Minecraft processes running. If supervisor bytes differ, the update **defers** while the runtime is active. Maintenance procedure: stop games through MMSManager, finish exports/backups and other jobs, check the panel + local status, then explicitly stop the **supervisor** via `sudo systemctl stop mmsmanager-agent-runtime.service`. This is a deliberate game-downtime operation; do not stop the unit while games are running. Retry the confirmed command; it fences new systemd starts and refuses other processes of the dedicated UID, rather than signaling an unknown PID. When maintenance is finished, explicitly start the runtime: `sudo systemctl start mmsmanager-agent-runtime.service`. A successful command does not mean the node is Online until its next authenticated heartbeat.

Previous release binaries are kept. If activation of an active transport fails its local process health check, selection returns to the previous compatible generation without restoring SQLite; sustained network reachability is checked in Nodes, not inferred from four seconds of process uptime. Manual rollback has the same checks and never rewrites data. Files rejected as corrupt or incorrectly signed are not installed at all, so the healthy version does not need rollback.

## Removal & emergency recovery

```sh
sudo mms-agentctl uninstall --confirm
```

Stop games/jobs and quiesce the supervisor first. Default uninstall removes managed units and programs but **keeps** configuration, trust pin, account, identity, registry, servers and backups. To request irreversible deletion during uninstall, the separate `--purge-data` option also requires `--delete-data 'DELETE ALL MMSMANAGER AGENT DATA'`. This deletes the **entire node state including backups and private keys**. No scheduled cleanup. Do not use purge for an ordinary reinstall or lost network connection.

After power loss or a failed switch: run `status`, inspect both journals and retained release generations, keep the service state as-is, and run `sudo mms-agentctl recover --confirm` only after reviewing the identified interruption. An unresolved transaction blocks another update. For a runtime-changing transaction, first confirm games are stopped, then quiesce the supervisor. Recovery selects only a compatible previous generation; if integrity, ownership, schema or service state is ambiguous, keep the supervisor stopped and preserve an offline copy of the complete data directory (including SQLite WAL/SHM), config and release metadata. Verify a known-compatible signed package and an independently verified backup in isolation; a database restore is a **separate operator decision**, never an updater action. Never manually point a prior binary at a newer database, delete WAL files, or wipe an existing identity. Inspect free space and permissions before retrying. Failed staging may leave unused immutable objects; do not prune objects referred to by a generation or pending operation.

## Preparing a future release (maintainer, not a node prerequisite)

Build natively on each target, from the same reviewed source/lockfile, Node **24.24.0**, pnpm **10.26.0**, and controlled build image:

```sh
pnpm install --frozen-lockfile
pnpm --filter @mmsmanager/shared build
pnpm --filter @minepanel/api build
pnpm --filter @mmsmanager/agent build
python3 deploy/agent/package.py --out /tmp/unsigned-native --revision 1
python3 -I deploy/agent/test_installer.py
python3 -I deploy/agent/test_release.py /tmp/unsigned-native
```

Manual CI workflow prepares **unsigned temporary draft artifacts** on two native runners. It has read-only repository permission and no production signing secrets; it does not create releases, tags, commits or pushes. It verifies repeat packaging. The format normalizes file order, uid/gid, modes and timestamps (tar and gzip) and derives internal dependency IDs from lock-store paths relative to the checkout. Native code and resolved dependency contents must be identical for reproducibility; no promise across arbitrary toolchain/image differences. Verify both jobs and compare native outputs before signing. To combine both native manifests/artifacts into a fresh output directory:

```sh
python3 deploy/agent/combine.py /trusted/build-x86_64 /trusted/build-aarch64 --out /tmp/audited-release
```

Only after trusted human release review use your out-of-repository signing facility to produce a raw Ed25519 signature over the **exact** manifest bytes. An isolated disposable example for QA only:

```sh
umask 077
openssl genpkey -algorithm ED25519 -out /private/test-only.key
openssl pkey -in /private/test-only.key -pubout -out /private/test-only.pub
openssl pkeyutl -sign -inkey /private/test-only.key -rawin -in /tmp/audited-release/manifest.json -out /tmp/audited-release/manifest.sig
openssl pkey -pubin -in /private/test-only.pub -outform DER | sha256sum
```

Never use a test key for a real deployment; never put a private key in source, a panel, the release directory or CI artifacts. No release/update is available before an operator supplies a separately trusted signed manifest. Trust-key rotation requires an independently authenticated manual operator procedure, not an instruction from a candidate manifest.
