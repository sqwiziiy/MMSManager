import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileLink } from './file-link.js'
import { DatabaseSync } from './sqlite.js'

const { opened } = vi.hoisted(() => ({ opened: [] as EventEmitter[] }))
vi.mock('ws', () => ({
  WebSocket: class extends EventEmitter {
    static OPEN = 1
    readyState = 1
    bufferedAmount = 0
    send = vi.fn()
    constructor(
      readonly url: URL,
      readonly options: { headers: Record<string, string>; rejectUnauthorized: boolean },
    ) {
      super()
      opened.push(this)
    }
    terminate() {
      if (this.readyState !== 1) return
      this.readyState = 3
      this.emit('close')
    }
  },
}))

type Socket = EventEmitter & {
  readyState: number
  options: { headers: Record<string, string>; rejectUnauthorized: boolean }
  send: ReturnType<typeof vi.fn>
}
const socket = (index: number) => opened[index] as Socket

describe('node file-channel supervisor binding', () => {
  const node = randomUUID(),
    session = randomUUID(),
    { privateKey } = generateKeyPairSync('ed25519')
  let dir: string, db: InstanceType<typeof DatabaseSync>, link: FileLink

  function owner(generation: string, seen = Date.now(), worlds = false) {
    db.prepare('INSERT OR REPLACE INTO owner VALUES(1,?,?,?)').run(node, generation, seen)
    db.exec(worlds ? 'INSERT OR REPLACE INTO data_capability VALUES(1)' : 'DELETE FROM data_capability')
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    opened.length = 0
    dir = mkdtempSync(join(tmpdir(), 'file-link-test-'))
    const root = join(dir, 'file-transfers')
    mkdirSync(root, { mode: 0o700 })
    const path = join(root, 'ipc.sqlite')
    db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE owner(id INTEGER PRIMARY KEY, node TEXT, generation TEXT, seen INTEGER);
      CREATE TABLE frames(id TEXT PRIMARY KEY, generation TEXT, deadline INTEGER, phase INTEGER, body TEXT);
      CREATE TABLE data_capability(version INTEGER PRIMARY KEY)`)
    link = new FileLink('https://panel.example', dir, {
      nodeId: node,
      key: privateKey,
      publicKey: '',
      active: true,
      activate: () => {},
    })
  })

  afterEach(() => {
    link.stop()
    db.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  it('probes while connected and refreshes the capability on a healthy new supervisor generation', () => {
    owner('first')
    link.tick(session)
    expect(opened).toHaveLength(1)
    expect(socket(0).options.headers['x-mms-worlds']).toBeUndefined()
    expect(socket(0).options.headers['x-mms-port-preflight']).toBeUndefined()
    db.exec("CREATE TABLE port_preflight_capability(generation TEXT PRIMARY KEY); INSERT INTO port_preflight_capability VALUES('second')")
    const first = socket(0)

    vi.setSystemTime(Date.now() + 2600)
    owner('first')
    link.tick(session)
    expect(opened).toHaveLength(1)
    expect(first.readyState).toBe(1)

    vi.setSystemTime(Date.now() + 2600)
    owner('second', Date.now(), true)
    link.tick(session)
    expect(first.readyState).toBe(3)
    link.tick(session)
    expect(opened).toHaveLength(2)
    expect(socket(1).options.rejectUnauthorized).toBe(true)
    expect(socket(1).options.headers['x-mms-worlds']).toBe('1')
    expect(socket(1).options.headers['x-mms-port-preflight']).toBe('1')
    expect(socket(1).options.headers['x-mms-runtime']).toBe(session)
    expect(socket(1).options.headers['x-mms-file-nonce']).not.toBe(first.options.headers['x-mms-file-nonce'])
  })

  it('refuses a stale-generation request before the next probe and never replays it after reopening', () => {
    owner('first', Date.now(), true)
    link.tick(session)
    owner('second', Date.now(), true)
    const request = {
      id: randomUUID(),
      session,
      node,
      server: randomUUID(),
      actor: 'admin',
      method: 'dataSubmit',
      input: { operation: randomUUID() },
      deadline: Date.now() + 5000,
    }
    socket(0).emit('message', Buffer.from(JSON.stringify(request)), false)
    expect(socket(0).readyState).toBe(3)
    expect(socket(0).send).not.toHaveBeenCalled()
    link.tick(session)
    expect(opened).toHaveLength(2)
    expect(db.prepare('SELECT count(*) AS count FROM frames').get()?.['count']).toBe(0)

    vi.setSystemTime(Date.now() + 3600)
    link.tick(session)
    expect(socket(1).readyState).toBe(3)
    link.tick(session)
    expect(opened).toHaveLength(2)
  })
})
