import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from './sqlite.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { panelOrigin } from './transport.js'
import { identity, readTicket } from './state.js'
import { snapshot } from './inventory.js'

describe('agent runtime', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mms-agent-unit-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const origin = 'https://panel.example'
  const nodeId = randomUUID()
  const ticket = () => ({
    nodeId,
    token: randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  })
  it('persists pending keys before enrollment, retains the active key until rotation confirmation', async () => {
    const t = ticket(),
      a = await identity(dir, origin, t)
    expect((await identity(dir, origin, t)).publicKey).toBe(a.publicKey)
    a.activate()
    expect((await identity(dir, origin, null)).publicKey).toBe(a.publicKey)
    const next = ticket(),
      b = await identity(dir, origin, next)
    expect(b.publicKey).not.toBe(a.publicKey)
    expect((await identity(dir, origin, null)).publicKey).toBe(a.publicKey)
    expect((await identity(dir, origin, next)).publicKey).toBe(b.publicKey)
    expect((await identity(dir, origin, null, true)).publicKey).toBe(b.publicKey)
    b.activate()
    expect((await identity(dir, origin, null)).publicKey).toBe(b.publicKey)
    await expect(identity(dir, 'https://different.example', null)).rejects.toThrow('bound')
    await expect(identity(dir, origin, { ...ticket(), nodeId: randomUUID() })).rejects.toThrow('bound')
  })
  it('accepts only private enrollment files; state never contains raw tickets', async () => {
    const t = ticket(),
      path = join(dir, 'enroll.json')
    await writeFile(path, JSON.stringify(t), { mode: 0o600 })
    expect(await readTicket(path)).toEqual(t)
    await identity(dir, origin, t)
    expect((await readFile(join(dir, 'identity.sqlite'))).includes(Buffer.from(t.token))).toBe(false)
    await chmod(path, 0o644)
    await expect(readTicket(path)).rejects.toThrow('private')
  })
  it('reports real host data and reads only registered local summaries without modifying the source', async () => {
    expect(snapshot().inventoryState).toBe('unconfigured')
    expect(snapshot(join(dir, 'absent')).inventoryState).toBe('unavailable')
    const dbPath = join(dir, 'registry.sqlite'),
      db = new DatabaseSync(dbPath),
      id = randomUUID()
    db.exec(
      'CREATE TABLE local_servers(id TEXT,name TEXT,loader TEXT,software TEXT,version TEXT,provider_id TEXT,removed_at TEXT)',
    )
    const insert = db.prepare('INSERT INTO local_servers VALUES (?,?,?,?,?,?,?)')
    insert.run(id, 'Test', null, 'paper', '1.21', 'local', null)
    insert.run(randomUUID(), 'Removed', null, 'vanilla', null, 'local', 'some-date')
    insert.run(randomUUID(), 'Other', null, 'unknown', null, 'elsewhere', null)
    db.close()
    const before = await readFile(dbPath)
    expect(snapshot(dbPath)).toMatchObject({
      host: { arch: process.arch },
      inventoryState: 'ready',
      servers: [{ id, name: 'Test', software: 'paper', version: '1.21' }],
    })
    expect(await readFile(dbPath)).toEqual(before)
  })
  it('accepts exact HTTPS origins only, never HTTP/URL credentials/path/query', () => {
    expect(panelOrigin(origin)).toBe(origin)
    for (const v of [
      'http://localhost',
      'https://user@panel.example',
      'https://panel.example/agent',
      'https://panel.example?q=1',
    ])
      expect(() => panelOrigin(v)).toThrow()
  })
})
