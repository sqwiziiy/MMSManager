# Updates and rollback

## Panel installed as a service

Use the [panel maintenance procedure](../deploy/panel/README.md#maintenance). Build and verify a local candidate first. Schedule downtime, stop local games normally, finish active jobs, and then stop the panel. Keep an independent offline backup of the complete state, configuration and game storage before starting a candidate that might migrate SQLite. A game backup alone is not a panel database backup. If an update fails, retain the previous release, snapshots, journals and diagnostic output; never replace just the binary or erase a WAL to make an older version start.

A service update requires the candidate to match both installed SQL migration ledgers exactly. An older alpha installation can therefore require a separately reviewed migration on an isolated copy before switching; do not treat this installer as a general migration tool. Panel updates and agent updates are separate. Updating the control host does not install code onto a game node. The panel installer has no automatic updater or release-download service.

## Foreground panel built from source

1. Review the intended revision, lockfile, release notes or supplied patch, and schema compatibility. Keep the previous checkout and a matching **consistent** backup of the database, private config, managed games, world trash and archives. Quiesce jobs and stop local games before stopping the panel for maintenance; do not discard SQLite WAL files.
2. Build the candidate in a separate checkout with `pnpm install --frozen-lockfile` and `pnpm build`. Test with a private copy and separate ports. Do not run two versions on the same live state.
3. Start the selected build with the same service user and approved configuration. Existing databases with pending Drizzle migrations get a verified pre-migration SQLite backup, **not** a substitute for a full offline backup. Confirm sign-in, permissions, server inventory, backup visibility and node connectivity before resuming work.
4. If a migration or recovery reports ambiguity, stop and retain all copies. A binary rollback is safe only when compatible with the **current** schema and files. If recovery requires restoring old data, plan that as a separate operator decision; never point an old binary at a newer database and hope.

A public release, artifact URL or production signing key is not assumed to exist for this checkout.

## Signed agent packages

Follow the [agent operator's commands](../deploy/agent/README.md#check-update-rollback). The local administrator runs `check` with the signed manifest and signature; `update` additionally requires explicit confirmation. The updater verifies its independent pinned release key, architecture, component hashes, protocol and migration contract before activating eligible binaries. The panel can show trusted release information but cannot invoke a root install.

- **Transport-only changes:** the existing supervisor and game processes continue running.
- **Supervisor changes:** the update defers while the runtime is active. Stop games normally and finish jobs, take/verify backups, then quiesce the supervisor as described in the operator guide. Resume it explicitly after maintenance and wait for an Online heartbeat.
- **Rollback/recover:** use the operator tool for the previous compatible binary generation; it does not rewind SQLite, keys, games or worlds. An ambiguous transaction needs inspection, not a second unrelated update.
- **Removal:** the default confirmed uninstall preserves private state, identity, registry, games and backups. Purging data is a separate irreversible action. See [removal and emergency recovery](../deploy/agent/README.md#removal--emergency-recovery).
