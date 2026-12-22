import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../db/client.js'
import { localServerRuntime, localServers } from '../db/schema.js'
import { JavaRuntimeRegistry } from '../servers/java.js'
import { ServerProcessManager } from '../servers/processes.js'
import { ServerRegistry } from '../servers/registry.js'
import { assertLocalBindings, providerBinding } from './bindings.js'
import { createLocalProvider } from './local.js'
import { ServerProviderRegistry } from './provider.js'

describe('local server provider safety', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof openDatabase>>
  let servers: ServerRegistry
  let id: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mms-provider-'))
    database = await openDatabase({ path: join(dir, 'test.sqlite') })
    servers = new ServerRegistry(database.db, dir, { MMSMANAGER_SERVER_ROOT: join(dir, 'servers') })
    await servers.prepare()
    id = randomUUID()
    const at = new Date().toISOString()
    database.db.insert(localServers).values({ id, name: 'Synthetic', directory: join(dir, 'servers', 'fixture'), source: 'created', software: 'vanilla',
      minMemoryMb: 512, maxMemoryMb: 1024, eula: 'accepted', managed: true, worldFolders: '[]', createdAt: at, updatedAt: at }).run()
    database.db.insert(localServerRuntime).values({ serverId: id, status: 'stopped', updatedAt: at }).run()
  })
  afterEach(async () => { database.native.close(); await rm(dir, { recursive: true, force: true }) })

  it('routes lifecycle and backup through the original shared operation lock', async () => {
    const processes = new ServerProcessManager(database.db, servers)
    const local = await createLocalProvider({ db: database.db, servers, processes, javaRuntimes: new JavaRuntimeRegistry(), timeZone: 'UTC' }, 15_000)
    try {
      const providers = new ServerProviderRegistry(server => providerBinding(database.db, server), [local.provider])
      const release = await processes.acquireStoppedServerOperation(id)
      try {
        await expect(providers.call(id, 'lifecycle', 'start', 'actor')).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
        await expect(providers.call(id, 'backups', 'create', 'actor')).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
        expect((await providers.call(id, 'runtime', 'get')).status).toBe('stopped')
      } finally { release() }
    } finally { await local.stop() }
  })

  it('fails closed even if an incompatible schema permits a NULL provider binding', () => {
    // SQLite TEMP tables shadow main tables on this isolated connection.
    database.native.exec("CREATE TEMP TABLE local_servers (id TEXT, provider_id TEXT); INSERT INTO temp.local_servers VALUES ('synthetic',NULL)")
    expect(() => assertLocalBindings(database.db)).toThrow('Unsupported server provider binding')
  })

  it('rejects a database from another provider generation before starting local reconciliation', async () => {
    // Simulate opening a future database on an older panel, without touching any host data.
    database.native.pragma('ignore_check_constraints = ON')
    database.native.prepare('UPDATE local_servers SET provider_id=? WHERE id=?').run('future-provider', id)
    database.native.pragma('ignore_check_constraints = OFF')
    expect(() => assertLocalBindings(database.db)).toThrow('Unsupported server provider binding')
    await expect(servers.prepare()).rejects.toThrow('Unsupported server provider binding')
    await expect(createLocalProvider({ db: database.db, servers, javaRuntimes: new JavaRuntimeRegistry(), timeZone: 'UTC' }, 15_000)).rejects.toThrow('Unsupported server provider binding')
  })
})
