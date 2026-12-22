import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { FileSpool, digest, refused } from './file-spool.js'
import { CHUNK_BYTES } from '@mmsmanager/shared/file-link'
describe('bounded node transfer spool', () => {
  let dir: string, spool: FileSpool
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mms-spool-'))
    spool = new FileSpool(dir)
  })
  afterEach(async () => {
    spool.close()
    await rm(dir, { recursive: true, force: true })
  })
  const begin = (data: Buffer, scope = 'owner', purpose: 'file' | 'jar' = 'file') =>
    spool.start(scope, {
      purpose,
      path: purpose === 'jar' ? 'fixture.jar' : 'fixture.bin',
      sha256: digest(data),
      size: data.length,
    })
  const part = (offset: number, b: Buffer) => ({ offset, data: b.toString('base64'), sha256: digest(b) })
  it('resumes only at acknowledged offsets, binds owner and checks content, before publishing once', async () => {
    const bytes = Buffer.alloc(CHUNK_BYTES + 607, 117),
      { id } = await begin(bytes)
    await expect(spool.chunk('other-node/server/user', id, part(0, bytes.subarray(0, 100)))).rejects.toMatchObject({
      code: 'TRANSFER_NOT_FOUND',
    })
    const c = part(0, bytes.subarray(0, CHUNK_BYTES))
    await expect(spool.chunk('owner', id, { ...c, sha256: '0'.repeat(64) })).rejects.toMatchObject({
      code: 'TRANSFER_INTEGRITY',
    })
    await spool.chunk('owner', id, c)
    await expect(spool.chunk('owner', id, c)).rejects.toMatchObject({ code: 'TRANSFER_OFFSET' })
    expect(spool.inspect('owner', id).offset).toBe(CHUNK_BYTES)
    await expect(spool.publish('owner', id, false, async () => true)).rejects.toMatchObject({
      code: 'TRANSFER_INCOMPLETE',
    })
    await spool.chunk('owner', id, part(CHUNK_BYTES, bytes.subarray(CHUNK_BYTES)))
    const result = await spool.publish('owner', id, false, async (_meta, input) => {
      const a = []
      for await (const b of input) a.push(b)
      return digest(Buffer.concat(a))
    })
    expect(result).toBe(digest(bytes))
    expect(() => spool.inspect('owner', id)).toThrow('TRANSFER_NOT_FOUND')
    expect(await readdir(dir)).toEqual([])
  })
  it('never promotes a mismatched full digest or cancelled upload', async () => {
    const { id } = await begin(Buffer.from('a'))
    await spool.chunk('owner', id, part(0, Buffer.from('b')))
    let published = false
    await expect(spool.publish('owner', id, false, async () => (published = true))).rejects.toMatchObject({
      code: 'TRANSFER_INTEGRITY',
    })
    expect(published).toBe(false)
    const b = await begin(Buffer.alloc(10))
    spool.cancel('owner', b.id)
    expect(() => spool.inspect('owner', b.id)).toThrow('TRANSFER_NOT_FOUND')
  })
  it('reserves twelve reviews without publication, honors operation phases and clears interrupted installs', async () => {
    const snapshot = await spool.snapshot('owner', 'previous.bin', {
      sizeBytes: 4,
      stream: Readable.from(['data']),
      cancel: () => {},
    })
    expect(snapshot.size).toBe(4)
    const pending = await Promise.all(Array.from({ length: 12 }, () => begin(Buffer.alloc(0), 'owner', 'jar')))
    await expect(begin(Buffer.alloc(0))).rejects.toMatchObject({ code: 'TRANSFER_QUOTA' })
    const { id } = pending[0]!
    await expect(spool.publish('owner', id, true, async () => true)).rejects.toMatchObject({ code: 'TRANSFER_PHASE' })
    await spool.publish('owner', id, false, async () => true)
    await expect(
      spool.publish('owner', id, true, async () => {
        throw refused('JAR_NOT_TRUSTED_ON_NODE')
      }),
    ).rejects.toThrow('JAR_NOT_TRUSTED_ON_NODE')
    expect(spool.inspect('owner', id).offset).toBe(0)
    await spool.publish('owner', id, true, async () => true)
    expect(() => spool.inspect('owner', id)).toThrow()
    for (const t of pending.slice(1)) spool.cancel('owner', t.id)
  })
  it('snapshots immutable downloads, verifies byte limits and releases the inherited file lock', async () => {
    let releases = 0
    const file = Buffer.from('file-tree'),
      s = await spool.snapshot('n/a', 'map.bin', {
        stream: Readable.from([file]),
        sizeBytes: file.length,
        cancel: () => {
          releases++
        },
      })
    file.fill(0)
    const tail = await spool.pull('n/a', s.id, 2)
    expect(Buffer.from(tail.data, 'base64').toString()).toBe('le-tree')
    expect(releases).toBe(1)
    await expect(spool.pull('n/b', s.id, 2)).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' })
    await expect(
      spool.snapshot('n/a', 'map.bin', {
        stream: Readable.from([file]),
        sizeBytes: 4,
        cancel: () => {
          releases++
        },
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_INTEGRITY' })
    expect(releases).toBe(2)
  })
})
