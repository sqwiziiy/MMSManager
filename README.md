<p align="center"><img src="apps/web/public/favicon.svg" width="64" height="64" alt="MMSManager icon"></p>

# MMSManager

**Mentality Minecraft Server Manager** is a Linux control panel for Minecraft game nodes. The controller serves the WebUI and API. Every new game runs on an enrolled node, on the same host or another machine; the controller itself does not run Java.

[Install the panel](docs/installation.md) · [Connect a game node](deploy/agent/README.md) · [User guide](docs/getting-started.md) · [Documentation](docs/README.md) · [Changelog](CHANGELOG.md) · [Панель и узлы (RU)](docs/node-first-deployment.ru.md)

![MMSManager dashboard on an isolated Linux workspace, with the optional first-login guide](docs/screenshots/dashboard.png)

## What you can do

- Create or import a server; select a compatible Java runtime, set memory limits and manage the game from its console. Schedule starts, stops, restarts and backups.
- Inspect logs and players, edit properties and files, and review mod or plugin conflicts before uploading a batch of JARs.
- Switch worlds, move an inactive world to private trash or restore it. Destructive workflows require confirmation and safety backups where applicable.
- See live host and game measurements alongside recorded history. Missing readings stay missing. Grant a Member specific operations on a specific server without making them a panel administrator.

The English/Russian WebUI works on desktop and mobile, in light or dark mode. Its optional guided tours point to real controls without operating your games. [See the desktop and mobile walkthrough](docs/getting-started.md#the-guide-on-desktop-and-mobile).

## Quick start on Linux

Build a panel package from a verified checkout **as your regular user**:

```sh
python3 deploy/panel/package.py --out "$PWD/panel.tar.gz"
```

Follow the [panel installer guide](deploy/panel/README.md) to verify the artifact and install the systemd service. Open **http://127.0.0.1:4174/setup** on the host for first-time setup. Prefer a foreground process? Use the [manual source instructions](docs/installation.md#build-and-run-locally).

**One host or several:** [enroll an agent](deploy/agent/README.md) wherever games should run. Even when colocated, the node uses a separate identity, service account, private state and outbound HTTPS/WSS connection. Only game nodes need Java. Already enrolled nodes keep their identity and data; for an older installation with locally registered games, use the [offline migration guide](docs/node-migration.ru.md) before switching.

## Alpha status

**0.1.0-alpha.4** is the node-first architecture preview. Existing game nodes keep their identities and worlds. If this panel still owns local games, read the [offline migration guide](docs/node-migration.ru.md) before switching. The native package checks cover Linux x86-64; do not assume ARM64, physical WAN or long-running behavior on your deployment. Verify backups and try a disposable game first.

For a service install, use systemd, glibc ≥2.34, Node.js 24 and Python 3.9+. Java is required on game hosts, not on a remote-only panel. Remote nodes require a trusted HTTPS/WSS origin. The [update tool](docs/updating.md) refuses incompatible SQLite migration histories; make a verified offline backup of the full state before upgrading.

[Configuration](docs/configuration.md) · [Security](docs/security.md) · [Backups & recovery](docs/backup-recovery.md) · [Updating](docs/updating.md) · [Troubleshooting](docs/troubleshooting.md) · [Architecture](docs/architecture.md)

Copyright © 2026 [Mentality](https://github.com/sqwiziiy). [Project repository](https://github.com/sqwiziiy/MMSManager) · [GNU GPL v3.0 only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
