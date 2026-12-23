import { sha256 } from '@noble/hashes/sha2.js'
import { serverFileListSchema, serverJarUploadPreviewSchema, serverJarUploadResultSchema } from '@mmsmanager/shared'
import { ApiRequestError, apiRequest, apiRequestResponse } from './client'

export type TransferDetail = { phase: 'hashing' | 'sending' | 'reconnecting' | 'checking' | 'receiving'; bytesPerSecond?: number }
export type TransferProgress = (percent: number, detail?: TransferDetail) => void

const CHUNK = 262_144
const MAX_FILE = 128 * 1024 * 1024
const MAX_JAR = 128 * 1024 * 1024
const MAX_DOWNLOAD = 1024 ** 3
const CHUNK_TIMEOUT = 30_000
const FINALIZE_TIMEOUT = 120_000
const approvedId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const shaPattern = /^[a-f0-9]{64}$/

const hex = (bytes: Uint8Array) => Array.from(bytes, (part) => part.toString(16).padStart(2, '0')).join('')

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid transfer response')
  return input as Record<string, unknown>
}
function number(input: unknown) {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) throw new TypeError('Invalid transfer offset')
  return input
}
const offsetSchema = { parse(input: unknown) { return { offset: number(record(input)['offset']) } } }
const sessionSchema = { parse(input: unknown) {
  const { id, offset, chunkSize } = record(input)
  if (typeof id !== 'string' || !approvedId.test(id) || chunkSize !== CHUNK) throw new TypeError('Invalid transfer session')
  return { id, offset: number(offset) }
} }
const transferable = (issue: unknown) => issue instanceof ApiRequestError
  ? [0, 408, 429, 502, 503, 504].includes(issue.status)
  : issue instanceof DOMException && issue.name === 'TimeoutError'

function timeoutWith(signal: AbortSignal, time = CHUNK_TIMEOUT) {
  return AbortSignal.any([signal, AbortSignal.timeout(time)])
}
function paused(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}
function base64(bytes: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  return btoa(binary)
}

async function hashFile(file: File, signal: AbortSignal, onProgress: TransferProgress) {
  const hash = sha256.create()
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    signal.throwIfAborted()
    const chunk = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer())
    hash.update(chunk)
    onProgress(Math.min(99, Math.round((offset + chunk.length) / file.size * 100)), { phase: 'hashing' })
  }
  signal.throwIfAborted()
  return hex(hash.digest())
}

const transferUrl = (base: string, id: string) => `${base}/transfers/${encodeURIComponent(id)}`
async function cancelTransfer(base: string, id: string) {
  await apiRequestResponse(transferUrl(base, id), { method: 'DELETE', signal: AbortSignal.timeout(6000) })
}

async function putChunk(base: string, id: string, offset: number, bytes: Uint8Array, signal: AbortSignal, reconnecting: () => void): Promise<number> {
  const end = offset + bytes.length
  const url = transferUrl(base, id)
  const body = JSON.stringify({ offset, data: base64(bytes), sha256: hex(sha256(bytes)) })
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      const confirmed = await apiRequest(url + '/chunks', offsetSchema, { method: 'PUT', body, signal: timeoutWith(signal) })
      if (confirmed.offset !== end) throw new Error('The transfer offset is inconsistent. No more bytes were sent.')
      return confirmed.offset
    } catch (issue) {
      if (!transferable(issue) || signal.aborted || attempt === 5) throw issue
      reconnecting()
      // The PUT may have written data even if the response was lost. Query the
      // acknowledged position before resending, not an optimistic local offset.
      let confirmed: number | null = null
      for (let check = 0; check < 5; check++) {
        await paused(Math.min(4000, 400 * 2 ** check), signal)
        try {
          const status = await apiRequest(url, sessionSchema, { signal: timeoutWith(signal, 7000) })
          if (status.id !== id || (status.offset !== offset && status.offset !== end)) {
            throw new Error('The transfer offset is inconsistent. No more bytes were sent.')
          }
          confirmed = status.offset
          break
        } catch (readIssue) {
          if (!transferable(readIssue) || signal.aborted || check === 4) throw readIssue
        }
      }
      if (confirmed === end) return end
      if (confirmed !== offset) throw new Error('The transfer could not be resumed safely.')
    }
  }
}

async function stageUpload(base: string, purpose: 'file' | 'jar', path: string, file: File,
  signal: AbortSignal, onProgress: TransferProgress): Promise<{ id: string; sha256: string }> {
  if (file.size > (purpose === 'jar' ? MAX_JAR : MAX_FILE)) throw new Error('The file exceeds the transfer size limit.')
  const sha = await hashFile(file, signal, onProgress)
  const session = await apiRequest(base + '/transfers', sessionSchema, {
    method: 'POST', body: JSON.stringify({ purpose, path, size: file.size, sha256: sha }), signal: timeoutWith(signal),
  })
  let offset = session.offset
  const start = performance.now()
  const speed = () => Math.max(0, (offset - session.offset) / Math.max(0.001, (performance.now() - start) / 1000))
  const percent = () => Math.min(99, file.size ? Math.round(offset / file.size * 100) : 99)
  try {
    if (offset > file.size || (offset !== file.size && offset % CHUNK !== 0)) throw new Error('The transfer offset is inconsistent. No more bytes were sent.')
    while (offset < file.size) {
      signal.throwIfAborted()
      const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer())
      offset = await putChunk(base, session.id, offset, bytes, signal, () => {
        onProgress(percent(), { phase: 'reconnecting' })
      })
      onProgress(percent(), { phase: 'sending', bytesPerSecond: speed() })
    }
    signal.throwIfAborted()
    return { id: session.id, sha256: sha }
  } catch (issue) {
    void cancelTransfer(base, session.id).catch(() => undefined)
    throw issue
  }
}

export async function uploadRemoteFile(base: string, path: string, file: File, signal: AbortSignal, onProgress: TransferProgress) {
  const { id } = await stageUpload(base, 'file', path, file, signal, onProgress)
  try {
    onProgress(99, { phase: 'checking' })
    return await apiRequest(transferUrl(base, id) + '/finish', serverFileListSchema, {
      method: 'POST', body: '{}', signal: timeoutWith(signal, FINALIZE_TIMEOUT),
    })
  } catch (issue) {
    void cancelTransfer(base, id).catch(() => undefined)
    throw issue
  }
}

export async function previewRemoteJar(base: string, file: File, signal: AbortSignal, onProgress: TransferProgress) {
  const { id, sha256: hash } = await stageUpload(base, 'jar', file.name, file, signal, onProgress)
  try {
    onProgress(99, { phase: 'checking' })
    const preview = await apiRequest(transferUrl(base, id) + '/finish', serverJarUploadPreviewSchema, {
      method: 'POST', body: '{}', signal: timeoutWith(signal, FINALIZE_TIMEOUT),
    })
    signal.throwIfAborted()
    return { ...preview, token: `${id}:${preview.token}`, sha256: hash }
  } catch (issue) {
    void cancelTransfer(base, id).catch(() => undefined)
    throw issue
  }
}

export async function installRemoteJar(base: string, wrappedToken: string, decision: 'add' | 'replace', signal: AbortSignal,
  onProgress: TransferProgress) {
  const id = wrappedToken.slice(0, 36)
  const token = wrappedToken.slice(37)
  if (!approvedId.test(id) || wrappedToken[36] !== ':' || !token) throw new Error('Review this JAR again before installing.')
  onProgress(99, { phase: 'checking' })
  return apiRequest(transferUrl(base, id) + '/install', serverJarUploadResultSchema, {
    method: 'POST', body: JSON.stringify({ token, decision }), signal: timeoutWith(signal, FINALIZE_TIMEOUT),
  })
}

export async function discardRemoteJar(base: string, wrappedToken: string) {
  const id = wrappedToken.slice(0, 36)
  if (wrappedToken[36] === ':' && approvedId.test(id)) await cancelTransfer(base, id)
}

export type PickedFile = { createWritable: () => Promise<WritableStream<Uint8Array>> }

export async function downloadRemoteFile(base: string, path: string, signal: AbortSignal, onProgress: TransferProgress, picked: PickedFile) {
  return downloadVerifiedRemote(base + '/files/download?' + new URLSearchParams({ path }), signal, onProgress, picked)
}

// Admission failures and resumptions share one retry budget; never repeat a mutation.
const MAX_READ_RETRIES = 5
const MAX_RETRY_WAIT_MS = 65_000
function readRetryWait(error: unknown, attempt: number, spent: number): number | null {
  if (!transferable(error) || attempt >= MAX_READ_RETRIES) return null
  if (error instanceof ApiRequestError && error.status === 429 &&
      !['RATE_LIMITED', 'DOWNLOAD_RATE_LIMITED', 'TRANSFER_BUSY', 'SERVER_FILE_BUSY'].includes(error.code ?? '')) return null
  const backoff = Math.min(4000, 400 * 2 ** attempt)
  const wait = Math.max(backoff, error instanceof ApiRequestError ? error.retryAfterMs ?? 0 : 0)
  return wait <= MAX_RETRY_WAIT_MS - spent ? wait : null
}

export async function downloadVerifiedRemote(url: string, signal: AbortSignal, onProgress: TransferProgress, picked: PickedFile,
  constraints: { maxBytes?: number; expectedSha256?: string } = {}) {
  let retries = 0, spent = 0
  const waitRead = async (error: unknown, offsetPercent: number) => {
    const wait = readRetryWait(error, retries, spent)
    if (wait === null || signal.aborted) throw error
    retries++; spent += wait
    onProgress(offsetPercent, { phase: 'reconnecting' })
    await paused(wait, signal)
  }
  const receive = async (headers?: Record<string, string>, percent = 0): Promise<Response> => {
    for (;;) {
      try { return await apiRequestResponse(url, { signal, headers }) }
      catch (error) { await waitRead(error, percent) }
    }
  }
  let result = await receive()
  signal.throwIfAborted()
  const sizeHeader = result.headers.get('content-length')
  const size = sizeHeader && /^\d+$/.test(sizeHeader) ? Number(sizeHeader) : null
  const expected = result.headers.get('x-content-sha256')
  const etag = result.headers.get('etag')
  if (!result.body || size === null || !Number.isSafeInteger(size) || size > (constraints.maxBytes ?? MAX_DOWNLOAD) || !expected || !shaPattern.test(expected) ||
      (constraints.expectedSha256 !== undefined && expected !== constraints.expectedSha256)) {
    await result.body?.cancel().catch(() => undefined)
    throw new Error('The download did not include a valid size and SHA-256.')
  }
  let sink: WritableStream<Uint8Array>
  try { sink = await picked.createWritable() }
  catch (error) { await result.body.cancel().catch(() => undefined); throw error }

  const writer = sink.getWriter()
  const hash = sha256.create()
  let offset = 0
  const start = performance.now()
  const onAbort = () => { void writer.abort(signal.reason).catch(() => undefined) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const reader = result.body!.getReader()
      let dropped = false
      try {
        for (;;) {
          signal.throwIfAborted()
          const chunk = await reader.read().catch((issue: unknown) => {
            if (signal.aborted) throw issue
            dropped = true
            return { done: true, value: undefined }
          })
          if (chunk.done) break
          const bytes = chunk.value
          if (!bytes || offset + bytes.length > size) throw new Error('The download exceeded the confirmed size.')
          await writer.write(bytes)
          hash.update(bytes)
          offset += bytes.length
          onProgress(size ? Math.min(99, Math.round(offset / size * 100)) : 99, {
            phase: 'receiving', bytesPerSecond: offset / Math.max(0.001, (performance.now() - start) / 1000),
          })
        }
      } catch (issue) {
        void reader.cancel(issue).catch(() => undefined)
        throw issue
      } finally { reader.releaseLock() }

      if (!dropped && offset === size) break
      if (!offset || offset >= size || etag !== `"${expected}"` || retries >= MAX_READ_RETRIES)
        throw new Error('The download stopped before the file could be verified.')
      const percent = Math.min(99, Math.round(offset / size * 100))
      await waitRead(new ApiRequestError(0, 'Stream interrupted.'), percent)
      result = await receive({ range: `bytes=${offset}-`, 'if-match': etag }, percent)
      if (!result.body || result.status !== 206 || result.headers.get('etag') !== etag ||
          result.headers.get('content-range') !== `bytes ${offset}-${size - 1}/${size}` ||
          result.headers.get('x-content-sha256') !== expected) {
        await result.body?.cancel().catch(() => undefined)
        throw new Error('The downloaded file changed. The partial download was discarded.')
      }
    }
    signal.throwIfAborted()
    if (hex(hash.digest()) !== expected) throw new Error('The download failed size or SHA-256 verification. No file was published.')
    // The browser commits the selected destination only once validation succeeds.
    await writer.close()
    onProgress(100, { phase: 'receiving' })
  } catch (issue) {
    await writer.abort(issue).catch(() => undefined)
    throw issue
  } finally {
    signal.removeEventListener('abort', onAbort)
    writer.releaseLock()
  }
}
