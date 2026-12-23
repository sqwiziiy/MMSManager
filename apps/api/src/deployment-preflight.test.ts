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
