import os from 'node:os'
import { createRequire } from 'node:module'
import { DatabaseSync } from './sqlite.js'
import { MAX_AGENT_SERVERS, agentSnapshotSchema, type AgentSnapshot } from '@mmsmanager/shared/agent'

const agentVersion: string = createRequire(import.meta.url)('../package.json').version
const revisionValue = process.env['MMS_AGENT_RELEASE_REVISION'] ?? ''
const installedRevision = /^[1-9]\d{0,15}$/.test(revisionValue) ? Number(revisionValue) : NaN


export function snapshot(path?: string): AgentSnapshot {
  const host = { hostname: os.hostname(), os: os.type() + ' ' + os.release(), arch: os.arch(), agentVersion,
    ...(Number.isSafeInteger(installedRevision) && installedRevision > 0 ? { agentReleaseRevision: installedRevision } : {}) }
  if (!path) return { host, inventoryState: 'unconfigured', servers: [] }
  let db: InstanceType<typeof DatabaseSync> | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=1000')
    // Mirrors MMSManager's active local registrations, not an arbitrary filesystem scan.
    const rows = db
      .prepare(
        `SELECT id,name,coalesce(loader,software) AS software,version FROM local_servers
       WHERE provider_id='local' AND removed_at IS NULL ORDER BY id LIMIT ?`,
      )
      .all(MAX_AGENT_SERVERS + 1)
    return agentSnapshotSchema.parse({ host, inventoryState: 'ready', servers: rows })
  } catch {
    return { host, inventoryState: 'unavailable', servers: [] }
  } finally {
    db?.close()
  }
}
