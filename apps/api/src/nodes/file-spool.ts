import { constants } from 'node:fs'
import { open, unlink, statfs, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { CHUNK_BYTES, transferChunk, transferStart } from '@mmsmanager/shared/file-link'
export const refused = (code: string) => Object.assign(new Error(code), { code })
export const digest = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const QUOTA = 2 * 1024 ** 3,
  RESERVE = 32 * 1024 ** 2,
  TTL = 15 * 60_000
type Meta = { purpose: 'file' | 'jar' | 'download'; path: string; size: number; sha256: string }
type Staged = Meta & {
  scope: string
  id: string
  fd: FileHandle
  offset: number
  expires: number
  busy: boolean
  reviewed: boolean
  cancelled?: boolean
  publishing?: boolean
}
export async function* blocks(fd: FileHandle, size: number, start = 0) {
  for (let at = start; at < size; ) {
    const b = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - at))
    const { bytesRead } = await fd.read(b, 0, b.length, at)
    if (!bytesRead) throw refused('TRANSFER_INTEGRITY')
    at += bytesRead
    yield b.subarray(0, bytesRead)
  }
}
export async function diskDigest(fd: FileHandle, size: number) {
  const h = createHash('sha256')
  for await (const b of blocks(fd, size)) h.update(b)
  return h.digest('hex')
}
async function writeAll(fd: FileHandle, b: Buffer, at: number) {
  for (let n = 0; n < b.length; ) {
    const { bytesWritten } = await fd.write(b, n, b.length - n, at + n)
    if (!bytesWritten) throw refused('TRANSFER_WRITE_FAILED')
    n += bytesWritten
  }
}
export class FileSpool {
  private readonly transfers = new Map<string, Staged>()
  private reserved = 0
  private opening = { upload: 0, download: 0 }
  private active = 0
  private timer: ReturnType<typeof setInterval>
  constructor(private root: string) {
    this.timer = setInterval(() => {
      for (const t of this.transfers.values()) if (!t.busy && t.expires <= Date.now()) this.drop(t)
    }, 30000)
    this.timer.unref()
  }
  close() {
    clearInterval(this.timer)
    for (const t of this.transfers.values()) this.drop(t)
  }
  private drop(t: Staged) {
    if (!this.transfers.delete(t.id)) return
    this.reserved -= t.size
    void t.fd.close().catch(() => {})
  }
  private async reserve(scope: string, data: Meta) {
    const lane = data.purpose === 'download' ? 'download' : 'upload'
    const occupied = [...this.transfers.values()].filter(
      (t) => (t.purpose === 'download') === (lane === 'download'),
    ).length
    if (occupied + this.opening[lane] >= (lane === 'download' ? 3 : 12) || this.reserved + data.size > QUOTA)
      throw refused('TRANSFER_QUOTA')
    this.opening[lane]++
    this.reserved += data.size
    const id = randomUUID(),
      path = join(this.root, id + '.part')
    let fd: FileHandle | undefined
    try {
      const fs = await statfs(this.root)
      if (fs.bavail * fs.bsize < this.reserved + 2 * data.size + RESERVE) throw refused('TRANSFER_NO_SPACE')
      fd = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
      // No filename survives a normal cancellation, transport crash, or supervisor exit.
      await unlink(path)
      const t: Staged = { ...data, id, scope, offset: 0, fd, busy: false, expires: Date.now() + TTL, reviewed: false }
      this.transfers.set(id, t)
      return t
    } catch (e) {
      this.reserved -= data.size
      await fd?.close()
      throw e
    } finally {
      this.opening[lane]--
    }
  }
  async start(scope: string, input: unknown) {
    const t = await this.reserve(scope, transferStart.parse(input))
    return this.status(t)
  }
  private status(t: Staged) {
    return { id: t.id, offset: t.offset, chunkSize: CHUNK_BYTES }
  }
  inspect(scope: string, id: string) {
    return this.status(this.get(scope, id))
  }
  private get(scope: string, id: string) {
    const t = this.transfers.get(id)
    if (!t || t.cancelled || t.scope !== scope || t.expires < Date.now()) throw refused('TRANSFER_NOT_FOUND')
    return t
  }
  cancel(scope: string, id: string) {
    const t = this.get(scope, id)
    if (t.publishing) throw refused('TRANSFER_COMMIT_IN_PROGRESS')
    t.cancelled = true
    if (!t.busy) this.drop(t)
    return { cancelled: true }
  }
  private async exclusive<T>(scope: string, id: string, fn: (t: Staged) => Promise<T>) {
    const t = this.get(scope, id)
    if (t.busy || this.active >= 3) throw refused('TRANSFER_BUSY')
    t.busy = true
    this.active++
    t.expires = Date.now() + (t.purpose === 'download' ? 60_000 : TTL)
    try {
      const result = await fn(t)
      if (t.cancelled) throw refused('TRANSFER_CANCELLED')
      return result
    } finally {
      if (t.cancelled) this.drop(t)
      t.busy = false
      this.active--
    }
  }
  async chunk(scope: string, id: string, input: unknown) {
    const c = transferChunk.parse(input)
    return this.exclusive(scope, id, async (t) => {
      if (t.purpose === 'download' || t.reviewed) throw refused('TRANSFER_PHASE')
      const b = Buffer.from(c.data, 'base64')
      if (b.toString('base64') !== c.data || b.length > CHUNK_BYTES || !b.length || digest(b) !== c.sha256)
        throw refused('TRANSFER_INTEGRITY')
      if (c.offset !== t.offset || b.length + t.offset > t.size) throw refused('TRANSFER_OFFSET')
      try {
        await writeAll(t.fd, b, c.offset)
        t.offset += b.length
        return { offset: t.offset }
      } catch (e) {
        this.drop(t)
        throw e
      }
    })
  }
  async publish<T>(scope: string, id: string, install: boolean, fn: (t: Meta, stream: Readable) => Promise<T>) {
    return this.exclusive(scope, id, async (t) => {
      if (t.purpose === 'download' || (install && (!t.reviewed || t.purpose !== 'jar'))) throw refused('TRANSFER_PHASE')
      if (t.offset !== t.size || (await t.fd.stat()).size !== t.size) throw refused('TRANSFER_INCOMPLETE')
      await t.fd.sync()
      if ((await diskDigest(t.fd, t.size)) !== t.sha256) {
        this.drop(t)
        throw refused('TRANSFER_INTEGRITY')
      }
      if (t.cancelled) throw refused('TRANSFER_CANCELLED')
      // Once the reviewed publication starts, do not claim a cancellation whose
      // outcome is ambiguous; the operator can refresh and inspect exact inventory.
      t.publishing = true
      const stream = Readable.from(blocks(t.fd, t.size), { objectMode: false })
      try {
        const r = await fn(t, stream)
        if (t.purpose === 'jar' && !install) t.reviewed = true
        else this.drop(t)
        return r
      } finally {
        t.publishing = false
        stream.destroy()
      }
    })
  }
  async snapshot(scope: string, path: string, source: { sizeBytes: number; stream: Readable; cancel: () => void }) {
    if (this.active >= 3) {
      source.cancel()
      throw refused('TRANSFER_BUSY')
    }
    this.active++
    let t: Staged | undefined
    try {
      t = await this.reserve(scope, { path, purpose: 'download', size: source.sizeBytes, sha256: '' })
      t.busy = true
      t.expires = Date.now() + 60_000
      const hash = createHash('sha256')
      for await (const part of source.stream) {
        const b = Buffer.from(part)
        if (t.offset + b.length > t.size) throw refused('TRANSFER_INTEGRITY')
        await writeAll(t.fd, b, t.offset)
        hash.update(b)
        t.offset += b.length
      }
      if (t.offset !== t.size) throw refused('TRANSFER_INTEGRITY')
      t.sha256 = hash.digest('hex')
      if ((await diskDigest(t.fd, t.size)) !== t.sha256) throw refused('TRANSFER_INTEGRITY')
      return { id: t.id, size: t.size, sha256: t.sha256 }
    } catch (e) {
      if (t) this.drop(t)
      throw e
    } finally {
      source.cancel()
      this.active--
      if (t) t.busy = false
    }
  }
  pull(scope: string, id: string, offset: number) {
    return this.exclusive(scope, id, async (t) => {
      if (t.purpose !== 'download' || !Number.isSafeInteger(offset) || offset < 0 || offset >= t.size)
        throw refused('TRANSFER_OFFSET')
      const b = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, t.size - offset))
      const r = await t.fd.read(b, 0, b.length, offset)
      if (r.bytesRead !== b.length) throw refused('TRANSFER_INTEGRITY')
      return { offset, data: b.toString('base64'), sha256: digest(b) }
    })
  }
}
