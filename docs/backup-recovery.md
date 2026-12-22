# Backups, worlds and recovery

A **server backup** protects Minecraft files under the selected server. It is not a backup of the panel, credentials or every game on a node. With Local Provider the archive lives on the panel host; with Agent Provider it lives on the game node. Keep an independent verified copy on a different device.

## Before changing a world

1. Select the right **node and server**, stop the managed game and wait for pending jobs. Inspect the active world and linked dimensions on **Worlds**. Do not remove dimensions using Files.
2. On **Backups**, inspect the policy, exclusions and available space; create and verify the snapshot. Download a copy if needed. Confirm you can restore it to a disposable instance before depending on it.
3. Before a restore, review its scope. A full restore replaces the selected server directory; it is not a merge. The operation verifies the source and first creates a safety copy. A newer world's format may be unreadable by an older Minecraft version: do not treat a binary downgrade as a world restore.
4. If the panel loses contact, check the original operation and its receipt on reconnect. Do not repeat a deletion or restore based on a timeout. If state is ambiguous, keep the server stopped.

## World trash

For a managed local server, on **Worlds** an administrator can move a registered top-level world to the
private trash, restore it, or permanently delete a selected trash item. Stop the
server first. Member access requires the corresponding explicit server operation; viewing a server alone does not grant trash or recovery powers. Permanent deletion needs
the item's exact UUID confirmation and **does not delete its safety backup**.
There is no age/size-based trash cleanup. Names under the active server are
server-relative; private host paths are not returned by the API.

This feature requires a **single running MMSManager instance**, Linux with procfs,
Python 3 on PATH, libc `renameat2(RENAME_NOREPLACE)`, and local filesystems
supporting directory fsync, anonymous `O_TMPFILE` creation and safe `linkat`
publication. Build installs the helper alongside the API JS. No pip package or
privileged service is required. The capability probes use private empty files.
Unsupported storage is refused, not silently handled by ordinary overwrite
renames. Other features do not need Python if no trash operation is pending.
Run the dedicated service account alone; unrelated hostile processes with the
same UID or root access are outside the protection boundary.

- Switch the active `level-name` in Properties before moving a former primary.
  The old folder is retained in the registry. Never trash an individual sibling
  Nether/End folder, a world with such siblings, nested registered roots, or an
  unknown layout. Nested dimension data *inside* the selected independent
  world travels with it. Vanilla, Fabric, Paper, Forge and NeoForge are
  recognized. Only independent Vanilla worlds can be restored under another
  validated `world-…` / `world_…` name. Paths outside the supported top-level
  name format are refused. No plugin or mod configuration is rewritten.
- Each move creates a full system safety backup, ignoring user exclusions, and
  verifies its archive and world manifest. Links, mount transitions, special
  files, unsafe omissions and unverified data abort the move. Reserve room for
  the full server backup plus a complete separate world copy. Restoring needs
  space for a complete staged world on the managed server's volume. Copies are
  created with private permissions; portable byte integrity is SHA-256, not a
  promise to preserve host ACLs, ownership, sparse extents or xattrs.
- Leave the original world name reserved after a move: file grants must not
  gain access to it if another process later creates it. Available trash entries
  hide only *missing* inventory rows, not real conflicting directories.

### Interrupted operations and operator recovery

Start, file mutations, other stopped-server operations and removal are locked
while an intent is pending. Removal/unregistration and whole-server backup
restore are also rejected while available trash would otherwise be stranded.
Keep **both** the data/backup volume and managed-server volume attached. Never
edit SQLite journal rows, clear a lock, or delete an ambiguous directory to
force a start.

1. Stop other writers. Check free space, mount identity, and service-account
   access on both volumes. Preserve a consistent offline copy of the panel
   database (including WAL if present), backups, private trash, and server.
2. In **Worlds → World trash**, note item ID, backup ID and phase. On API startup
   recovery resumes from SQLite; **Retry recovery** retries the same verified
   intent. If a separate world has appeared at a pending destination, preserve
   it at a different unused location *outside* the managed tree before retrying.
   An ordinary restore conflict before journaling instead allows another safe
   Vanilla name. Neither path overwrites an existing world.
3. Operator-only layout: relative to the data directory, `world-trash/<server-id>/<item-id>/payload`
   contains the private verified world; `server-backups` holds the independent
   full backup. Relative to the stopped server, `.mmsmanager/world-trash/<item-id>/`
   holds the private temporary `original` or `restoring` tree. Do not copy
   fixtures into these locations or substitute a new inode for an expected
   directory. Item IDs and the expected device/inode identities are persisted.
4. Phases: `move-copy` copies into the private payload; `move-park` verifies
   both trees and renames the original into private custody on **its own**
   volume; `move-clean` verifies the payload again before retiring that
   private original. `restore-copy` leaves trash intact and prepares a verified
   staging tree; `restore-publish` installs it using non-replacing rename on
   the target filesystem. `restore-clean` is the committed, verified publication:
   only the redundant private copy is retired, with start still blocked until
   housekeeping finishes. Interrupted `purging` resumes only a previously
   UUID-confirmed deletion; the verified safety archive remains pinned.
5. If integrity/identity cannot be re-established, leave the original panel
   blocked. Preserve all remaining copies, recover/compare data on a separate
   offline clone from the retained archive with operator assistance, and only
   bring a verified installation back online. A successful move/restore never
   depends on cross-filesystem rename or deletes an unverified active path.

For a remote game, investigate on its owning node, including its registry, journal, archives and private trash; the panel does not hold a second copy of the world's bytes. See [remote worlds and backups](../apps/agent/README.md#remote-worlds-and-backups). The [archive comparison tool](../tools/backup-reconcile.py) is read-only and designed for a private, quiescent copy of an agent runtime; it does not adopt orphan archives, restore games or repair broken state.
