import { z } from 'zod'
export { z }
export const CHUNK_BYTES = 256 * 1024
export const FILE_FRAME = 2 * 1024 * 1024
export const transferDigest = z.string().regex(/^[a-f0-9]{64}$/)
export const transferStart = z
  .object({
    purpose: z.enum(['file', 'jar']),
    path: z.string().min(1).max(2048),
    size: z
      .number()
      .int()
      .min(0)
      .max(128 * 1024 * 1024),
    sha256: transferDigest,
  })
  .strict()
export const transferChunk = z
  .object({
    offset: z.number().int().nonnegative(),
    data: z
      .string()
      .min(4)
      .max(4 * Math.ceil(CHUNK_BYTES / 3)),
    sha256: transferDigest,
  })
  .strict()
// Deliberately narrow delegation. No code, configuration, creation, renames or node-level files.
export const memberTextPath=z.string().max(512).regex(/^member-shared\/(?:[a-z0-9][a-z0-9_-]{0,62}\/){0,8}[a-z0-9][a-z0-9_-]{0,62}\.txt$/)
export const installPort = z.number().int().min(1).max(65535)
export const nodeInstallPort = installPort.min(1024)
export const portPreflightInput = z.object({port: nodeInstallPort}).strict()
export const portPreflightResult = z.object({
  port: installPort, available: z.boolean(), reason: z.enum(['available','registered','in-use','unavailable']),
}).strict().refine(v => v.available === (v.reason === 'available'))
export type PortPreflightResult = z.infer<typeof portPreflightResult>
export const fileMethods = z.enum([
  'portPreflight',
  'wsSessions', 'configCancel','wsLogs', 'wsPlayers', 'wsLists',
  'list',
  'read',
  'write','memberText',
  'create',
  'move',
  'copy',
  'rename',
  'delete',
  'propertiesGet',
  'propertiesSet',
  'mods',
  'enable',
  'disable',
  'quarantine',
  'restoreMod',
  'begin',
  'chunk',
  'inspect',
  'cancel',
  'finish',
  'install',
  'download',
  'pull',
  'release',
  'dataRead', 'dataReserve', 'dataSubmit', 'dataGet', 'dataList', 'backupDownload', 'backupReady', 'previewBegin', 'previewReady',
])
export type FileMethod = z.infer<typeof fileMethods>
export const fileRequest = z
  .object({
    id: z.uuid(),
    session: z.uuid(),
    node: z.uuid(),
    server: z.uuid(),
    actor: z.string().min(1).max(80),
    method: fileMethods,
    input: z.unknown(),
    deadline: z.number().int().positive(),
  })
  .strict()
export type FileRequest = z.infer<typeof fileRequest>
export function fileProof(node: string, session: string, nonce: string) {
  return 'mms/file-link/v1\n' + node + '\n' + session + '\n' + nonce
}

export const workspaceLogQuery = z.object({
  sessionId:z.union([z.uuid(),z.literal('legacy')]), after:z.coerce.number().int().safe().nonnegative().optional(),
  before:z.coerce.number().int().safe().positive().optional(), limit:z.coerce.number().int().min(1).max(24).default(24),
  forward:z.boolean().optional(), search:z.string().max(120).optional(),severity:z.enum(['info','debug','warn','error','unknown']).optional()
}).strict().refine(q=>q.after===undefined || q.before===undefined)
const names = z.array(z.string().regex(/^[A-Za-z0-9_]{3,16}$/)).max(2048).nullable()
export const workspaceLists = z.object({onlineMode:z.boolean().nullable(),ops:names,bans:names,whitelist:names}).strict()
