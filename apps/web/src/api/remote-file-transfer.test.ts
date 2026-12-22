import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadRemoteFile, installRemoteJar, previewRemoteJar, uploadRemoteFile } from './remote-file-transfer'

const base = '/api/v1/admin/nodes/4cede5ee-beec-4467-8fa4-b69e03e8adb6/servers/3ebcbd74-2ab4-45ac-8770-35db3dd7b50a'
const serverId = base.split('/').at(-1)
const id = 'a4d76105-d8b3-4f4a-9df5-b0dd83e95dc6'
const token = 'a'.repeat(64)
const chunkSize = 262144
const hash = (bytes: NodeJS.ArrayBufferView) => createHash('sha256').update(bytes).digest('hex')
const digest = { sha256: hash(new Uint8Array([5, 9, 3, 5])) }
const inventory = { serverId, path: '', breadcrumbs: [], entries: [], truncated: false, trashCount: 0, canCreate: true, canUpload: true, mutationReason: null }
const json = (body: unknown, status = 200) => Response.json(body, { status })

afterEach(() => vi.unstubAllGlobals())

describe('bounded browser remote transfers', () => {
  it('sends one complete SHA-256 and uses the committed offset after a lost chunk response', async () => {
    const data = Buffer.alloc(chunkSize + 1024, 17)
    const file = new File([new Uint8Array(data)], 'fixture.bin')
    const sent: { offset: number; bytes: Buffer }[] = []
    const calls: string[] = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url.replace(base, '')}`)
      if (url.endsWith('/transfers')) {
        expect(JSON.parse(String(init?.body))).toEqual({ purpose: 'file', path: 'diagnostics/fixture.bin', size: data.length, sha256: hash(data) })
        return json({ id, offset: 0, chunkSize })
      }
      if (url.endsWith('/chunks')) {
        const { offset, data: encoded, sha256 } = JSON.parse(String(init?.body))
        const bytes = Buffer.from(encoded, 'base64')
        expect(bytes.length).toBeLessThanOrEqual(chunkSize)
        expect(sha256).toBe(hash(bytes))
        sent.push({ offset, bytes })
        if (offset === 0) throw new TypeError('Fixture lost the HTTP response')
        return json({ offset: offset + bytes.length })
      }
      if (url.endsWith(id)) return json({ id, offset: chunkSize, chunkSize })
      if (url.endsWith('/finish')) return json(inventory)
      throw Error('Unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    await expect(uploadRemoteFile(base, 'diagnostics/fixture.bin', file, new AbortController().signal, () => undefined)).resolves.toEqual(inventory)
    expect(sent.map((part) => part.offset)).toEqual([0, chunkSize])
    expect(Buffer.concat(sent.map((part) => part.bytes))).toEqual(data)
    expect(calls).toEqual(['POST /transfers', `PUT /transfers/${id}/chunks`, `GET /transfers/${id}`, `PUT /transfers/${id}/chunks`, `POST /transfers/${id}/finish`])
  })

  it('stages an extension once and sends only the staged token during install', async () => {
    const bytes = new Uint8Array([5, 9, 3, 5])
    const file = new File([bytes], 'fixture.jar')
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/transfers')) return json({ id, offset: 0, chunkSize })
      if (url.endsWith('/chunks')) return json({ offset: bytes.length })
      if (url.endsWith('/finish')) return json({ token, conflict: { fileName: 'Fixture.jar', state: 'enabled' }, modId: null, modIdConflicts: [] })
      if (url.endsWith('/install')) {
        expect(JSON.parse(String(init?.body))).toEqual({ token, decision: 'replace' })
        return json({ installed: true, restartRequired: true })
      }
      throw Error('Unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    const reviewed = await previewRemoteJar(base, file, signal, () => undefined)
    expect(reviewed.sha256).toBe(digest.sha256)
    expect(reviewed.conflict?.fileName).toBe('Fixture.jar')
    expect(await installRemoteJar(base, reviewed.token, 'replace', signal, () => undefined)).toEqual({ installed: true, restartRequired: true })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  function writable() {
    const written: number[] = []
    const closed = vi.fn()
    const aborted = vi.fn()
    const sink = new WritableStream<Uint8Array>({
      write(chunk) { written.push(...chunk) }, close: closed, abort: aborted,
    })
    return { file: { createWritable: async () => sink }, written, closed, aborted }
  }

  it('resumes a download only at the offset already written and with the original digest validator', async () => {
    const bytes = new Uint8Array([5, 9, 3, 5])
    const headers = { 'x-content-sha256': digest.sha256, etag: `"${digest.sha256}"` }
    const first = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes.slice(0, 2)); controller.close() } })
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const request = new Headers(init?.headers)
      if (!request.has('range')) return new Response(first, { headers: { ...headers, 'content-length': '4' } })
      expect(request.get('range')).toBe('bytes=2-')
      expect(request.get('if-match')).toBe(headers.etag)
      return new Response(bytes.slice(2), { status: 206, headers: { ...headers, 'content-range': 'bytes 2-3/4' } })
    })
    vi.stubGlobal('fetch', fetch)
    const output = writable()
    await downloadRemoteFile(base, 'diagnostics/fixture.bin', new AbortController().signal, () => undefined, output.file)
    expect(output.written).toEqual([...bytes])
    expect(output.closed).toHaveBeenCalledTimes(1)
    expect(output.aborted).not.toHaveBeenCalled()
  })

  it('aborts the writable staging file on a digest mismatch and never commits it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([5, 9, 8, 5]), { headers: {
      'content-length': '4', 'x-content-sha256': digest.sha256, etag: `"${digest.sha256}"`,
    } })))
    const output = writable()
    await expect(downloadRemoteFile(base, 'diagnostics/fixture.bin', new AbortController().signal, () => undefined, output.file))
      .rejects.toThrow('failed size or SHA-256')
    expect(output.closed).not.toHaveBeenCalled()
    expect(output.aborted).toHaveBeenCalledTimes(1)
  })
})
