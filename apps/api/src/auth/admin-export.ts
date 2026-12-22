import { Readable } from 'node:stream'
import type { FastifyRequest } from 'fastify'
import type { AppDatabase } from '../db/client.js'
import { NodeError } from '../nodes/store.js'
import { verifySession } from './delegation.js'

/** A full export, unlike ordinary scoped files, always requires a current administrator
 * session. Never send a new chunk on the strength of the role at request admission. */
export function adminExportStream(db: AppDatabase, req: FastifyRequest, archive: { stream: AsyncIterable<Buffer>; cancel(): void }, now: () => number = Date.now): Readable {
  const authorize = () => {
    if (verifySession(db, req, now()) !== 'administrator') throw new NodeError(403, 'SERVER_PERMISSION_REQUIRED')
  }
  // Directory traversal and archive preparation can outlive the session too.
  try { authorize() } catch (error) { archive.cancel(); throw error }
  return Readable.from((async function* () {
    try {
      for await (const chunk of archive.stream) {
        authorize()
        yield chunk
      }
    } finally { archive.cancel() }
  })(), { objectMode: false, highWaterMark: 1 })
}
