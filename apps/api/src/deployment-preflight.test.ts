import Database from 'better-sqlite3'
import { describe, it, expect } from 'vitest'
import { assertPanelActivation } from './deployment-preflight.js'

describe('offline Local ownership handoff guard', () => {
  it('refuses active and retained inventory, even in explicitly selected controller mode', () => {
    const db = new Database(':memory:')
    db.exec("CREATE TABLE local_servers(id TEXT); INSERT INTO local_servers VALUES('retained')")
    expect(() => assertPanelActivation(db,'controller')).toThrow('Local state')
    expect(() => assertPanelActivation(db,'legacy-local')).not.toThrow()
    db.close()
  })
  it('refuses unfinished unbound installs even before a local server exists', () => {
    const db = new Database(':memory:')
    db.exec("CREATE TABLE server_install_operations(status TEXT); INSERT INTO server_install_operations VALUES('downloading')")
    expect(() => assertPanelActivation(db,'controller')).toThrow('Local state')
    db.exec("UPDATE server_install_operations SET status='completed'")
    expect(() => assertPanelActivation(db,'controller')).not.toThrow()
    db.close()
  })
  it('refuses missing destinations, partial mapping and a second local owner', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE local_servers(id TEXT); CREATE TABLE agent_nodes(id TEXT);
      CREATE TABLE node_first_local_handoff_v1(server_id TEXT, destination_node TEXT, snapshot_digest TEXT);
      INSERT INTO local_servers VALUES('a'); INSERT INTO node_first_local_handoff_v1 VALUES('a','n','${'a'.repeat(64)}');`)
    expect(() => assertPanelActivation(db,'controller')).toThrow('Incomplete')
    db.exec("INSERT INTO agent_nodes VALUES('n')")
    expect(() => assertPanelActivation(db,'controller')).not.toThrow()
    expect(() => assertPanelActivation(db,'legacy-local')).toThrow('second local runtime')
    db.exec("INSERT INTO local_servers VALUES('b')")
    expect(() => assertPanelActivation(db,'controller')).toThrow('Local state')
    db.close()
  })
})

describe('terminal permanent purge proof', () => {
  function fixture() {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE local_servers(id TEXT PRIMARY KEY, source TEXT, managed INTEGER, directory TEXT, removed_at TEXT, registration_discarded_at TEXT);
      CREATE TABLE local_server_removal_operations(id TEXT PRIMARY KEY, server_id TEXT, source TEXT, directory TEXT, mode TEXT, state TEXT,
        error_code TEXT, error_message TEXT, created_at TEXT, updated_at TEXT);
      INSERT INTO local_servers VALUES('old','created',1,'/old/game','2026-01-02T00:00:00Z',NULL);
      INSERT INTO local_server_removal_operations VALUES('action','old','created','/old/game','permanent','purged',NULL,NULL,'2026-01-01T00:00:00Z','2026-01-03T00:00:00Z');`)
    return db
  }
  it('accepts a verified purge read-only and never needs a handoff marker or a new ID', () => {
    const db = fixture()
    try {
      db.exec(`CREATE TABLE delegated_transfers(node,server,expires);
        INSERT INTO delegated_transfers VALUES('local','old',0),('real-node','old',9223372036854775807);`)
      db.pragma('query_only=ON')
      const before = db.serialize()
      assertPanelActivation(db,'controller')
      expect(db.serialize()).toEqual(before)
    } finally { db.close() }
  })
  it.each([
    ['active row', 'UPDATE local_servers SET removed_at=NULL'],
    ['no journal', 'DELETE FROM local_server_removal_operations'],
    ['mismatched server', "UPDATE local_server_removal_operations SET server_id='different'"],
    ['mismatched path', "UPDATE local_server_removal_operations SET directory='/other/game'"],
    ['mismatched source', "UPDATE local_server_removal_operations SET source='imported'"],
    ['unmanaged/imported', "UPDATE local_servers SET source='imported',managed=0;UPDATE local_server_removal_operations SET source='imported'"],
    ['unregistered/retained', "UPDATE local_server_removal_operations SET mode='unregister',state='unregistered'"],
    ['discarded registration only', "UPDATE local_servers SET registration_discarded_at=removed_at;UPDATE local_server_removal_operations SET mode='unregister',state='unregistered'"],
    ['failed purge', "UPDATE local_server_removal_operations SET state='failed'"],
    ['uncleared error', "UPDATE local_server_removal_operations SET error_code='RECOVERY_REQUIRED'"],
    ['pending purge', "UPDATE local_server_removal_operations SET state='purging'"],
    ['stale receipt', "UPDATE local_server_removal_operations SET updated_at='2025-01-01'"],
    ['another current registration', "INSERT INTO local_servers VALUES('live','created',1,'/old/game',NULL,NULL)"],
    ['ambiguous removal', "INSERT INTO local_server_removal_operations SELECT 'another',server_id,source,directory,mode,'recovery-required',error_code,error_message,created_at,updated_at FROM local_server_removal_operations"],
    ['later unregister', "INSERT INTO local_server_removal_operations SELECT 'later',server_id,source,directory,'unregister','unregistered',NULL,NULL,'2026-01-03','2026-01-04' FROM local_server_removal_operations"],
    ['live runtime', "CREATE TABLE local_server_runtime(server_id,status,process_pid); INSERT INTO local_server_runtime VALUES('old','running',42)"],
    ['open session', "CREATE TABLE local_server_sessions(server_id,ended_at); INSERT INTO local_server_sessions VALUES('old',NULL)"],
    ['restorable world', "CREATE TABLE world_trash(server_id,pending,phase); INSERT INTO world_trash VALUES('old',0,'available')"],
    ['unresolved restore', "CREATE TABLE local_server_backup_restores(status); INSERT INTO local_server_backup_restores VALUES('recovery-required')"],
    ['software recovery', "CREATE TABLE local_server_events(id,server_id,action,occurred_at); INSERT INTO local_server_events VALUES(1,'old','server-software-recovery-required','2026-01-02')"],
    ['pending local transfer', "CREATE TABLE delegated_transfers(node,server,expires); INSERT INTO delegated_transfers VALUES('local','old',9223372036854775807)"],
    ['pending backup deletion', 'CREATE TABLE backup_deletions(id); INSERT INTO backup_deletions VALUES(1)'],
  ])('refuses %s', (_name, update) => {
    const db = fixture()
    try {
      db.exec(update)
      db.pragma('query_only=ON')
      expect(() => assertPanelActivation(db,'controller')).toThrow('Local state')
    } finally { db.close() }
  })
})
