# Changelog

## 0.1.0-alpha.3

Compared with [0.1.0-alpha.2](https://github.com/sqwiziiy/MMSManager/releases/tag/v0.1.0-alpha.2):

- Run the panel with Local Provider alone or add remote Linux game hosts with the optional Agent. Configured agents connect outbound over HTTPS/WSS; their local supervisor owns the games and schedules if the panel disconnects.
- Manage remote Minecraft processes, console sessions, searchable logs, players, files, properties, and core versions from the same workspace. Transfers verify integrity; approving executable JARs remains a node-operator decision. Remote permissions are assigned per node and server. Administrative operations stay explicit.
- Move inactive worlds to private trash and restore them on either a local or remote managed server. Remote backups stay on their owning node. Destructive workflows use confirmation, safety copies, and recovery journals where applicable; they do not guess when a previous operation is ambiguous.
- View local and remote host and game measurements with retained minute, hourly, and daily history. Missing samples remain gaps; a lost connection is not a game stop.
- Upload JARs in batches with conflict review. Server pages load on demand, the notification centre adds unread actions, and the optional English/Russian onboarding points to controls without operating your games.
- Build a native Linux panel package and install it as a dedicated systemd service without building or downloading dependencies as root. The panel and the Agent have separate deployment and update procedures.

This is an alpha. The native reference is Debian 13 x86-64 with systemd; the owner's accepted-tree checks included Vanilla 1.21.4 / Java 21, a world restore and reboot. Physical LAN/WAN, native ARM64 and long-running memory behavior are unverified. The service updater refuses incompatible SQLite migration ledgers. This release does not provide production-signed Agent packages; use the [reviewed-source instructions](apps/agent/README.md#install-on-a-trusted-node) or wait for signed artifacts. See [installation](docs/installation.md), [updates](docs/updating.md), and [backups](docs/backup-recovery.md) before using existing worlds.

## Earlier releases

- [0.1.0-alpha.2](https://github.com/sqwiziiy/MMSManager/releases/tag/v0.1.0-alpha.2)
- [0.1.0-alpha.1](https://github.com/sqwiziiy/MMSManager/releases/tag/v0.1.0-alpha.1)
