import type Database from 'better-sqlite3'

const handoffTable = 'node_first_local_handoff_v1'
const manual = 'Local state is still owned by this panel. Start with MMSMANAGER_PANEL_MODE=legacy-local or use the verified offline node migration. No data has been removed.'
const hasTable = (db: Database.Database, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))

/** Runs before migrations or workers on old installations. Never writes or trusts an env bypass. */
export function assertPanelActivation(db: Database.Database, mode: 'controller' | 'legacy-local'): void {
  const has = (table: string, where: string) =>
    hasTable(db, table) && Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`).get())
  const handed = hasTable(db, handoffTable)
  if (mode === 'legacy-local') {
    // Only the original, never the handed-off controller copy, may be used for rollback.
    if (handed) throw new Error('This database was handed off to a node. Refusing to start a second local runtime.')
    return
  }
  if (handed) {
    if (!hasTable(db, 'local_servers') || !hasTable(db, 'agent_nodes') ||
        !has(handoffTable, '1') || has(handoffTable, `snapshot_digest IS NULL OR typeof(snapshot_digest) != 'text' OR length(snapshot_digest) != 64 OR snapshot_digest GLOB '*[^0-9a-f]*'
        OR NOT EXISTS (SELECT 1 FROM local_servers l WHERE l.id=${handoffTable}.server_id)
        OR NOT EXISTS (SELECT 1 FROM agent_nodes n WHERE n.id=${handoffTable}.destination_node)`))
      throw new Error('Incomplete Local-to-node handoff; refusing activation.')
  }
  if (has('local_servers', handed ? `NOT EXISTS (SELECT 1 FROM ${handoffTable} h WHERE h.server_id=local_servers.id)` : '1'))
    throw new Error(manual)
  // Even an empty inventory does not prove that a pending import/install or recovery is finished.
  const unresolved: ReadonlyArray<[string, string]> = [
    ['backup_deletions', '1'],
    ['server_install_operations', "status NOT IN ('completed','failed')"],
    ['server_zip_imports', "state NOT IN ('published','expired','failed')"],
    ['local_server_runtime', "status NOT IN ('stopped','crashed') OR process_pid IS NOT NULL"],
    ['local_server_world_operations', "status NOT IN ('completed','rolled-back')"],
    ['local_server_backup_restores', "status NOT IN ('completed','rolled-back')"],
    ['local_server_removal_operations', "state NOT IN ('purged','unregistered')"],
    ['world_trash', 'pending<>0'],
    ['local_server_automation_jobs', "status='running'"],
    ['local_server_restart_jobs', "status='running'"],
  ]
  if (unresolved.some(([t, w]) => has(t, w))) throw new Error(manual)
}
