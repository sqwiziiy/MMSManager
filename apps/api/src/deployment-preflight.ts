import type Database from 'better-sqlite3'

const handoffTable = 'node_first_local_handoff_v1'
const manual = 'Local state is still owned by this panel. Start with MMSMANAGER_PANEL_MODE=legacy-local or use the verified offline node migration. No data has been removed.'
const hasTable = (db: Database.Database, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))

// A permanent purge intentionally keeps the registration for backups and history.
// Only the lifecycle journal for this exact instance can discharge local ownership.
// No directory access: a Controller is not necessarily on the historical game host.
function isPurgedTombstone(db: Database.Database): string {
  const hasColumns = (table: string, required: string[]) => {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as {name: string}[]).map(c => c.name))
    return required.every(name => columns.has(name))
  }
  if (!hasColumns('local_servers', ['id','source','managed','directory','removed_at','registration_discarded_at'])
      || !hasColumns('local_server_removal_operations', ['id','server_id','source','directory','mode','state','error_code','error_message','created_at','updated_at']))
    return '0' // Older or partial schemas cannot establish a purge.

  const additionalFences: [string, string][] = [
    ['local_server_sessions', 'server_id=local_servers.id AND ended_at IS NULL'],
    ['local_server_runtime', "server_id=local_servers.id AND (status IS NOT 'stopped' OR process_pid IS NOT NULL)"],
    ['world_trash', "server_id=local_servers.id AND (pending IS NOT 0 OR phase IS NULL OR phase NOT IN ('restored','purged'))"],
    ['schedule_proposals', "node='local' AND server=local_servers.id"],
    // A transfer ticket cannot authorize anything after its millisecond deadline.
    ['delegated_transfers', "node='local' AND server=local_servers.id AND (typeof(expires)!='integer' OR expires>unixepoch('subsec')*1000)"],
  ]
  const clear = additionalFences.filter(([t]) => hasTable(db,t))
    .map(([t,w]) => `NOT EXISTS (SELECT 1 FROM ${t} WHERE ${w})`)
  if (hasTable(db,'local_server_events')) clear.push(`(SELECT action FROM local_server_events
    WHERE server_id=local_servers.id AND action IN ('server-software-replaced','server-software-rolled-back','server-software-recovery-required')
    ORDER BY occurred_at DESC,id DESC LIMIT 1) IS NOT 'server-software-recovery-required'`)
  return `EXISTS (SELECT 1 FROM local_server_removal_operations p
    WHERE local_servers.managed=1 AND local_servers.source='created' AND local_servers.registration_discarded_at IS NULL
      AND p.id IS NOT NULL AND p.server_id=local_servers.id AND p.mode='permanent' AND p.state='purged'
      AND p.directory=local_servers.directory AND p.source=local_servers.source
      AND p.error_code IS NULL AND p.error_message IS NULL
      AND julianday(p.created_at)<=julianday(local_servers.removed_at) AND julianday(local_servers.removed_at)<=julianday(p.updated_at)
      AND NOT EXISTS (SELECT 1 FROM local_server_removal_operations other WHERE other.server_id=p.server_id AND other.id IS NOT p.id
        AND (other.mode IS NOT 'unregister' OR other.state IS NOT 'unregistered' OR other.source IS NOT p.source OR other.directory IS NOT p.directory
          OR other.error_code IS NOT NULL OR other.error_message IS NOT NULL OR julianday(other.updated_at) IS NULL
          OR julianday(other.updated_at)>=julianday(p.created_at)))
      ${clear.map(check => 'AND '+check).join(' ')})`
}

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
  const unmapped = handed ? `NOT EXISTS (SELECT 1 FROM ${handoffTable} h WHERE h.server_id=local_servers.id)` : '1'
  if (has('local_servers', unmapped) && has('local_servers', `(${unmapped}) AND NOT (${isPurgedTombstone(db)})`))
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
