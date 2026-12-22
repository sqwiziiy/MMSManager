import { describe, expect, it, vi } from 'vitest'
import type { FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/client.js'
import { users } from '../db/schema.js'
import { adminExportStream } from './admin-export.js'

describe('full ZIP export authorization', () => {
  it.each(['logout', 'demotion', 'expiry'] as const)('closes the archive before yielding any more bytes after %s', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'admin-export-test-'))
    const opened = await openDatabase({ path: join(dir, 'fixture.sqlite') })
    try {
      const user = randomUUID(), token = randomUUID(), at = new Date().toISOString()
      const expires = Date.now() + 60_000
      opened.db.insert(users).values({ id:user, username:'fixture', usernameKey:'fixture', displayName:'Fixture', role:'administrator', enabled:true, passwordHash:'!', createdAt:at, updatedAt:at, passwordChangedAt:at }).run()
      opened.native.prepare('INSERT INTO sessions(token_hash,csrf_hash,user_id,created_at,expires_at,last_seen_at) VALUES(?,?,?,?,?,?)').run(token,'fixture',user,at,new Date(expires).toISOString(),at)
      const req = { principal:{ userId:user, tokenHash:token, role:'administrator' } } as FastifyRequest
      let clock = Date.now(), resume!: () => void
      const wait = new Promise<void>(r => { resume=r })
      const cancel = vi.fn(), data:Buffer[] = []
      const source = (async function* () { yield Buffer.from('one'); await wait; yield Buffer.from('two') })()
      const out = adminExportStream(opened.db, req, {stream:source, cancel}, () => clock)
      const closed = once(out, 'error')
      out.on('data', (b:Buffer) => {
        data.push(b)
        if (mode==='logout') opened.native.prepare('UPDATE sessions SET revoked_at=? WHERE token_hash=?').run(at, token)
        if (mode==='demotion') opened.native.prepare("UPDATE users SET role='member' WHERE id=?").run(user)
        if (mode==='expiry') clock=expires
        resume()
      })
      const [error] = await closed
      expect(error).toMatchObject({status:403})
      expect(Buffer.concat(data).toString()).toBe('one')
      expect(cancel).toHaveBeenCalledOnce()
      const prepared = {stream:source, cancel:vi.fn()}
      expect(() => adminExportStream(opened.db, req, prepared, () => clock)).toThrow()
      expect(prepared.cancel).toHaveBeenCalledOnce()
    } finally { opened.native.close(); await rm(dir,{recursive:true,force:true}) }
  })
})
