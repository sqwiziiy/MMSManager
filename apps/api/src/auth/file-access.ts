import { explicitState } from './delegation.js'
import type { OperationId } from '@mmsmanager/shared'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { constants, closeSync, fstatSync, readSync, realpathSync } from 'node:fs'
import { lstatSync, openSync, remoteFileScope } from '../servers/scoped-filesystem.js'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { fileAccessOperationSchema, serverFileAccessUpdateSchema, type FileAccessOperation, type FileAccessRule, type MemberFileOperation, type ServerFileAccess, type ServerFileAccessUpdate } from '@mmsmanager/shared'
import type { AppDatabase } from '../db/client.js'
import { auditEvents, localServerEvents, localServers, serverAccessGrants, serverFileAccess, users } from '../db/schema.js'
import { classifyFilePath, decideFileOperation, portableFileName, type FileActor } from '../servers/file-policy.js'
import { parseJavaProperties } from '../servers/java-properties.js'

const reservedEnginePath = /^(?:bukkit\.yml|spigot\.yml|paper\.yml|commands\.yml|permissions\.yml|config\/paper-(?:global|world-defaults)\.yml)$/i
const reservedDirectory = new Set(['easyauth', 'mods', 'plugins', 'backup', 'backups', 'worlds', 'cache', 'bundler', 'configurations', 'defaultconfigs'])
const privateArchive = /(?:^|[. _-])(?:backup|db|sqlite3?|bak|old|sql|tar|gz|zip|7z)(?:$|[. _-])/

const operations = fileAccessOperationSchema.options
const grantable = new Set<FileAccessOperation>(['list', 'read', 'download'])

export class FileAccessError extends Error {
  constructor(readonly code: 'FILE_ACCESS_NOT_FOUND' | 'FILE_ACCESS_INVALID' | 'FILE_ACCESS_CONFLICT' | 'FILE_ACCESS_FORBIDDEN', message: string) { super(message) }
}

export function normalizeRulePath(value: string): string {
  if (!value) return ''
  const segments = value.split('/')
  if (value.length > 2048 || segments.length > 16 || segments.some((segment) => {
    const normalized = portableFileName(segment)
    return !segment || segment.length > 255 || normalized === '.' || normalized === '..' || /[\\/:]/.test(normalized)
      || /[. ]$/.test(normalized) || Array.from(normalized).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/.test(normalized)
  })) throw new FileAccessError('FILE_ACCESS_INVALID', 'Use a safe relative path without traversal or reserved names.')
  return segments.map(portableFileName).join('/')
}

function matches(rule: FileAccessRule, path: string): boolean {
  return rule.path === path || (rule.scope === 'subtree' && (rule.path === '' || path.startsWith(rule.path + '/')))
}

function validateUpdate(input: ServerFileAccessUpdate, worlds: ReadonlySet<string>): ServerFileAccessUpdate {
  const parsed = serverFileAccessUpdateSchema.parse(input)
  if (new Set(parsed.operations).size !== parsed.operations.length) throw new FileAccessError('FILE_ACCESS_INVALID', 'Duplicate operation grants are unavailable.')
  const seen = new Set<string>()
  const rules = parsed.rules.map((rule) => {
    const path = normalizeRulePath(rule.path)
    if ((!path && rule.scope !== 'subtree') || (rule.operation === 'list' && rule.scope !== 'subtree')) {
      throw new FileAccessError('FILE_ACCESS_INVALID', 'List rules and root rules must use directory scope.')
    }
    const parts = path ? path.split('/') : []
    if (rule.effect === 'allow' && (classifyFilePath(parts, worlds) !== 'ordinary' || parts.some((p) => ['mods', 'plugins'].includes(p)))) {
      throw new FileAccessError('FILE_ACCESS_INVALID', 'Protected server paths cannot be granted to Members.')
    }
    const key = JSON.stringify([rule.operation, path, rule.scope])
    if (seen.has(key)) throw new FileAccessError('FILE_ACCESS_INVALID', 'Duplicate or conflicting path rules are unavailable.')
    seen.add(key)
    return { ...rule, path }
  })
  return { ...parsed, rules }
}

export type FileAccessContext = {
  delegated?: ReadonlySet<OperationId>
  legacyReadScope?:boolean
  remoteRoot?: string
  actor: FileActor
  enabled: boolean
  operations: ReadonlySet<MemberFileOperation>
  rules: FileAccessRule[]
  worlds: ReadonlySet<string>
}

export const fileOperationId:Partial<Record<FileAccessOperation,OperationId>>={list:'files.view',read:'files.view',download:'files.download',create:'files.create',edit:'files.edit',upload:'files.upload',move:'files.rename',rename:'files.rename',trash:'files.delete'}
export function decideScopedFileAccess(context: FileAccessContext, parts: string[], operation: FileAccessOperation): ServerFileAccess['effective'][number] {
  const { actor, worlds } = context
  const hard = decideFileOperation(parts, operation, actor, worlds)
  const result = (allowed: boolean, source: ServerFileAccess['effective'][number]['source'], matchedPath: string | null, reason: string | null): ServerFileAccess['effective'][number] =>
    ({ operation, allowed, source, matchedPath, reason })
  if (context.remoteRoot) {
    const lower = parts.map(portableFileName)
    if (classifyFilePath(parts, worlds) !== 'ordinary' || reservedEnginePath.test(lower.join('/'))
      || lower.some(p => p.startsWith('.') || reservedDirectory.has(p) || privateArchive.test(p))) {
      return result(false, 'protected', null, 'This path is outside remote file management.')
    }
    for (let i = 1; i <= parts.length; i++) {
      const current = join(context.remoteRoot, ...parts.slice(0, i))
      try { if (!lstatSync(current).isDirectory()) continue }
      catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === 'FILE_TREE_LIMIT') throw e
        if (code === 'ENOENT') break
        return result(false, 'protected', null, 'Directory access could not be verified.')
      }
      for (const marker of ['level.dat', 'level.dat_old', 'region', 'dimensions', 'session.lock']) {
        try {
          lstatSync(join(current, marker))
          return result(false, 'protected', null, 'World directories are not available remotely.')
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code
          if (code === 'FILE_TREE_LIMIT') throw e
          if (code !== 'ENOENT' && code !== 'ENOTDIR') return result(false, 'protected', null, 'Directory access could not be verified.')
        }
      }
    }
  }
  if (!context.enabled) return result(false, 'none', null, 'Server file view access is not granted.')
  if(actor==='member'&&context.delegated){
    const id=fileOperationId[operation],p=parts.map(portableFileName),path=p.join('/'),extended=context.delegated.has('files.fullScope')
    if(!id||!context.delegated.has(id))return result(false,'none',null,'This operation is not delegated.')
    const denied=context.rules.some(r=>r.effect==='deny'&&matches(r,path)&&(r.operation===operation||r.operation==='list'))
    if(denied)return result(false,'explicit',null,'A path rule denies access.')
    // Explicit scope is not a switch to an administrator filesystem identity. Private, executable,
    // bound mount, hardlink, registered world and archive safeguards still apply in the service.
    const scopeOK=extended||p[0]==='member-shared'||(operation==='list'&&!p.length)
    const isRead=grantable.has(operation)
    if(classifyFilePath(parts,worlds)==='ordinary'&&scopeOK&&(!isRead||extended||!context.legacyReadScope)){
      const safeName=/^[a-z0-9][a-z0-9 _-]{0,80}(?:\.txt)?$/i
      if(isRead||p.length&&p.every(x=>safeName.test(x))&&(extended||p.length>1))return result(true,'explicit',null,null)
    }
    if(!isRead)return result(false,'protected',null,'File mutations are restricted to ordinary documents and safe subdirectories.')
  }
  if (!hard.allowed) return result(false, 'protected', null, hard.reason)
  if (!parts.length && operation !== 'list' && operation !== 'create' && operation !== 'upload') return result(false, 'none', null, 'Choose a file or folder path.')
  if (actor === 'administrator') return result(true, 'explicit', null, null)
  if (!grantable.has(operation)) return result(false, 'protected', null, 'File changes require an Administrator.')
  if (!context.operations.has(operation as MemberFileOperation)) return result(false, 'none', null, 'The operation is not granted.')
  const path = parts.map(portableFileName).join('/')
  const relevant = context.rules.filter((rule) => matches(rule, path))
  const denied = relevant.filter((rule) => rule.effect === 'deny' && (rule.operation === operation || rule.operation === 'list'))
    .sort((a, b) => b.path.length - a.path.length)[0]
  if (denied) return result(false, denied.path === path ? 'explicit' : 'inherited', denied.path, 'A path rule denies access.')
  const allowed = relevant.filter((rule) => rule.operation === operation && rule.effect === 'allow')
    .sort((a, b) => b.path.length - a.path.length)[0]
  if (!allowed) return result(false, 'none', null, 'No matching path rule grants this operation.')
  return result(true, allowed.path === path ? 'explicit' : 'inherited', allowed.path, null)
}

export class ServerFileAccessService {
  private readonly worldCache = new Map<string, { identity: string; paths: string[] }>()
  constructor(private readonly db: AppDatabase, private readonly now: () => number = Date.now, private readonly managedRoot?: string) {}

  private configuredWorlds(directory: string): string[] {
    if (!this.managedRoot) throw new Error('Managed root is unavailable.')
    const root = realpathSync(this.managedRoot)
    if (dirname(resolve(directory)) !== root || realpathSync(directory) !== resolve(directory)) throw new Error('Unsafe server directory.')
    const path = join(directory, 'server.properties')
    let stat
    try { stat = lstatSync(path) } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65_536) throw new Error('Unsafe properties file.')
    const identity = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
    const cached = this.worldCache.get(path)
    if (cached?.identity === identity) return cached.paths
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = fstatSync(fd)
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) throw new Error('Properties changed.')
      const buffer = Buffer.alloc(65_537)
      let length = 0
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, length)
        if (!count) break
        length += count
      }
      const after = fstatSync(fd)
      if (length !== stat.size || after.nlink !== 1 || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('Properties changed.')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))
      const name = parseJavaProperties(text).get('level-name')
      const normalized = name ? normalizeRulePath(name) : ''
      const paths = normalized ? [normalized, ...(!normalized.includes('/') ? [normalized + '_nether', normalized + '_the_end'] : [])] : []
      if (this.worldCache.size >= 500) this.worldCache.clear()
      this.worldCache.set(path, { identity, paths })
      return paths
    } finally { closeSync(fd) }
  }

  private server(serverId: string) {
    const server = this.db.select().from(localServers).where(and(eq(localServers.id, serverId), isNull(localServers.removedAt))).get()
    if (!server || server.source !== 'created' || !server.managed) throw new FileAccessError('FILE_ACCESS_NOT_FOUND', 'File access is available only for managed servers.')
    const worlds = new Set(['world', 'world_nether', 'world_the_end'])
    try {
      const names: unknown = JSON.parse(server.worldFolders)
      if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || !normalizeRulePath(name))) throw new Error()
      for (const name of names as string[]) worlds.add(normalizeRulePath(name))
      for (const name of this.configuredWorlds(server.directory)) worlds.add(name)
    } catch { throw new FileAccessError('FILE_ACCESS_FORBIDDEN', 'The registered world paths cannot be verified.') }
    return { server, worlds }
  }

  context(serverId: string, userId: string): FileAccessContext {
    const { worlds, server } = this.server(serverId)
    // Only the private, authenticated supervisor invocation carries this scope; no login,
    // admin role, enabled account, or grant is created in either database.
    if(remoteFileScope() && userId==='runtime-service') return {actor:'administrator',enabled:true,operations:new Set(['list','read','download']),rules:[],worlds,remoteRoot:server.directory}
    const account = this.db.select({ role: users.role, enabled: users.enabled }).from(users).where(eq(users.id, userId)).get()
    if (!account?.enabled) throw new FileAccessError('FILE_ACCESS_FORBIDDEN', 'File access is unavailable.')
    if (account.role === 'administrator') return { actor: 'administrator', enabled: true, operations: new Set(['list', 'read', 'download']), rules: [], worlds }
    const grant = this.db.select().from(serverAccessGrants).where(and(eq(serverAccessGrants.serverId, serverId), eq(serverAccessGrants.userId, userId))).get()
    const row = this.db.select().from(serverFileAccess).where(and(eq(serverFileAccess.serverId, serverId), eq(serverFileAccess.userId, userId))).get()
    let config: ServerFileAccessUpdate = { revision: 0, operations: [], rules: [] }
    if (row) {
      try { config = validateUpdate({ revision: row.revision, operations: JSON.parse(row.operations), rules: JSON.parse(row.rules) }, worlds) }
      catch { /* malformed stored rules deny all file access */ }
    }
    const v2=explicitState(this.db,'local',serverId,userId)
    return { actor:'member',enabled:v2?v2.permissions.includes('server.view'):Boolean(grant?.viewServer&&grant.viewFiles),operations:new Set(config.operations),rules:config.rules,worlds,...(v2?{delegated:new Set(v2.permissions),legacyReadScope:!!grant?.viewFiles,remoteRoot:server.directory}:{}) }
  }

  get(serverId: string, userId: string, path: string): ServerFileAccess {
    const { worlds } = this.server(serverId)
    const account = this.db.select({ role: users.role }).from(users).where(eq(users.id, userId)).get()
    if (account?.role !== 'member') throw new FileAccessError('FILE_ACCESS_NOT_FOUND', 'Choose a Member account.')
    const row = this.db.select().from(serverFileAccess).where(and(eq(serverFileAccess.serverId, serverId), eq(serverFileAccess.userId, userId))).get()
    let config: ServerFileAccessUpdate = { revision: 0, operations: [], rules: [] }
    if (row) {
      try { config = validateUpdate({ revision: row.revision, operations: JSON.parse(row.operations), rules: JSON.parse(row.rules) }, worlds) }
      catch { throw new FileAccessError('FILE_ACCESS_INVALID', 'Stored file rules could not be verified. Review the configuration.') }
    }
    const events = this.db.select({ detail: localServerEvents.detail }).from(localServerEvents)
      .where(and(eq(localServerEvents.serverId, serverId), eq(localServerEvents.action, 'server-access-trusted-management-revoked')))
      .orderBy(desc(localServerEvents.id)).all()
    const revoked = { files: false, mods: false }
    for (const event of events) {
      try {
        const detail = JSON.parse(event.detail) as { memberUserId?: string; manageFiles?: number; manageMods?: number }
        if (detail.memberUserId === userId) { revoked.files ||= Boolean(detail.manageFiles); revoked.mods ||= Boolean(detail.manageMods) }
      } catch { /* ignore unrelated malformed historical events */ }
    }
    let context: FileAccessContext
    try { context = this.context(serverId, userId) }
    catch { context = { actor: 'member', enabled: false, operations: new Set(), rules: [], worlds } }
    const normalized = normalizeRulePath(path)
    const parts = normalized ? normalized.split('/') : []
    return { ...config, revoked, effective: operations.map((operation) => decideScopedFileAccess(context, parts, operation)) }
  }

  update(serverId: string, userId: string, actorUserId: string, input: ServerFileAccessUpdate): void {
    const { worlds } = this.server(serverId)
    const config = validateUpdate(input, worlds)
    const at = new Date(this.now()).toISOString()
    this.db.transaction((tx) => {
      const actor = tx.select({ role: users.role, enabled: users.enabled }).from(users).where(eq(users.id, actorUserId)).get()
      const member = tx.select({ role: users.role, enabled: users.enabled }).from(users).where(eq(users.id, userId)).get()
      if (actor?.role !== 'administrator' || !actor.enabled) throw new FileAccessError('FILE_ACCESS_FORBIDDEN', 'Administrator access is required.')
      if (member?.role !== 'member' || !member.enabled) throw new FileAccessError('FILE_ACCESS_NOT_FOUND', 'Choose an enabled Member account.')
      const previous = tx.select().from(serverFileAccess).where(and(eq(serverFileAccess.serverId, serverId), eq(serverFileAccess.userId, userId))).get()
      if ((previous?.revision ?? 0) !== config.revision) throw new FileAccessError('FILE_ACCESS_CONFLICT', 'File access changed. Reload before saving.')
      const values = { operations: JSON.stringify(config.operations), rules: JSON.stringify(config.rules), revision: config.revision + 1, updatedAt: at, updatedBy: actorUserId }
      const digest = (operations: string, rules: string) => createHash('sha256').update(operations + '\n' + rules).digest('hex')
      tx.insert(serverFileAccess).values({ serverId, userId, ...values }).onConflictDoUpdate({ target: [serverFileAccess.serverId, serverFileAccess.userId], set: values }).run()
      tx.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-file-access-updated', outcome: 'success', occurredAt: at,
        detail: JSON.stringify({ memberUserId: userId, revision: values.revision, operations: config.operations, ruleCount: config.rules.length,
          previousHash: previous ? digest(previous.operations, previous.rules) : null, policyHash: digest(values.operations, values.rules) }) }).run()
      tx.insert(auditEvents).values({ actorUserId, subjectUserId: userId, action: 'server.file-access.updated', outcome: 'success', occurredAt: at }).run()
    })
  }
}
