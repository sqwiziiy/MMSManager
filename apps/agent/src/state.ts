import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, createPrivateKey } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from './sqlite.js'
import { agentTicketSchema, type AgentTicket } from '@mmsmanager/shared/agent'

const own = (uid: number) => !process.getuid || uid === process.getuid()
export async function readTicket(path: string): Promise<AgentTicket | null> {
  let fd
  try {
    fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || !own(stat.uid) || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 4096)
      throw new Error('Enrollment file must be a private regular file')
    const buf = Buffer.alloc(4097)
    const { bytesRead } = await fd.read(buf)
    if (bytesRead > 4096) throw new Error('Enrollment file exceeds limit')
    return agentTicketSchema.parse(JSON.parse(buf.subarray(0, bytesRead).toString('utf8')))
  } finally {
    await fd.close()
  }
}
export type Identity = { nodeId: string; key: KeyObject; publicKey: string; active: boolean; activate: () => void }
export async function identity(
  directory: string,
  origin: string,
  ticket: AgentTicket | null,
  preferPending = false,
): Promise<Identity> {
  const dir = resolve(directory)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await lstat(dir)
  if (!stat.isDirectory() || !own(stat.uid) || stat.mode & 0o077)
    throw new Error('State directory must be private and owner-only')
  const path = join(dir, 'identity.sqlite')
  const fh = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const info = await fh.stat()
    if (!info.isFile() || info.nlink !== 1 || !own(info.uid) || info.mode & 0o077)
      throw new Error('Identity file is not private')
  } finally {
    await fh.close()
  }
  const db = new DatabaseSync(path)
  try {
    db.exec(
      'PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY CHECK(id IN (1,2)), node TEXT NOT NULL, origin TEXT NOT NULL, stamp TEXT NOT NULL, pem TEXT NOT NULL); BEGIN IMMEDIATE',
    )
    const base = db.prepare('SELECT node, origin, stamp, pem FROM identity WHERE id=1').get()
    const pending = db.prepare('SELECT node, origin, stamp, pem FROM identity WHERE id=2').get()
    const stamp = ticket && createHash('sha256').update(ticket.token).digest('hex')
    let row = ticket && pending?.['stamp'] === stamp ? pending : preferPending ? (pending ?? base) : (base ?? pending)
    if (row && (row['origin'] !== origin || (ticket && row['node'] !== ticket.nodeId)))
      throw new Error('Identity is bound to another node or origin')
    if (ticket && (!row || row['stamp'] !== stamp)) {
      if (Date.parse(ticket.expiresAt) <= Date.now()) throw new Error('Expired enrollment ticket')
      const { privateKey } = generateKeyPairSync('ed25519')
      const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
      db.prepare('INSERT OR REPLACE INTO identity(id,node,origin,stamp,pem) VALUES(2,?,?,?,?)').run(
        ticket.nodeId,
        origin,
        stamp!,
        pem,
      )
      row = { node: ticket.nodeId, origin, stamp: stamp!, pem }
    }
    if (!row) throw new Error('No identity or enrollment file')
    db.exec('COMMIT')
    await chmod(path, 0o600)
    const key = createPrivateKey(String(row['pem']))
    const expected = String(row['stamp'])
    const activate = () => {
      const conn = new DatabaseSync(path)
      try {
        conn.exec('PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
        conn
          .prepare(
            'INSERT OR REPLACE INTO identity SELECT 1,node,origin,stamp,pem FROM identity WHERE id=2 AND stamp=?',
          )
          .run(expected)
        conn.prepare('DELETE FROM identity WHERE id=2 AND stamp=?').run(expected)
        conn.exec('COMMIT')
      } finally {
        conn.close()
      }
    }
    return {
      nodeId: String(row['node']),
      key,
      activate,
      active: base?.['stamp'] === row['stamp'],
      publicKey: createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64url'),
    }
  } finally {
    db.close()
  }
}
