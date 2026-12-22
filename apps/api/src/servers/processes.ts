import { beginCgroup, endCgroup, fatalReport, cause, currentProcessOperation, withProcessOperation } from './process-exit.js'
import { readExitSummary, type ProcessExitSummary } from '@mmsmanager/shared'
import { parseCpuCounters, ProcessCpuSampler } from './process-cpu.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, open, lstat, readFile, realpath, readdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { dirname, join, resolve } from 'node:path'
import { asc, count, desc, eq, gt, isNull, lt, max, min, and, sql } from 'drizzle-orm'
import type { FileHandle } from 'node:fs/promises'
import type { AppDatabase } from '../db/client.js'
import { localServerBackupRestores, localServerConsoleEntries, localServerEvents, localServerRemovalOperations, localServerRuntime, localServerSessions, localServerWorldOperations, worldTrash, localServers } from '../db/schema.js'
import { gameInput } from '@mmsmanager/shared/remote'
import { jvmOptionsSchema } from '@mmsmanager/shared'
import type { ServerRuntime, ServerConsoleEntry, ServerConsoleSession, ServerPlayerList, ServerPlayerAction, ServerPlayerActionResult } from '@mmsmanager/shared'
import type { ServerRegistry } from './registry.js'
import type { JavaRuntime, JavaRuntimeRegistry } from './java.js'
import { classifyJavaMinimum, manualJavaOverrideFingerprint, selectAutomaticJavaRuntime } from './java-selection.js'
import { isLoopbackPortAvailable } from './install.js'
import { jvmArguments, updateGeneratedStartScript } from './runtime.js'
import { isNativeLoader, resolveNativeLaunch } from './native-loader.js'
import { finishServerSession, parseOwnedServerLogLine, recordServerResourceSample, recordStructuredServerEvent, startServerSession } from './history.js'

const MAX_LOG_SEGMENT_BYTES = 16 * 1024 * 1024
const MAX_TOTAL_RAW_LOG_BYTES = 256 * 1024 * 1024
const MAX_LINE_BYTES = 8192
const MAX_CONSOLE_ENTRIES = 5000
const CONSOLE_TRANSACTION_LINES = 256
type ConsoleWrite = typeof localServerConsoleEntries.$inferInsert
const PLAYER_ACTION_COMMANDS: Record<ServerPlayerAction, (username: string | null) => string> = {
  kick: (username) => `kick ${username}`,
  ban: (username) => `ban ${username}`,
  pardon: (username) => `pardon ${username}`,
  op: (username) => `op ${username}`,
  deop: (username) => `deop ${username}`,
  'whitelist-add': (username) => `whitelist add ${username}`,
  'whitelist-remove': (username) => `whitelist remove ${username}`,
  'whitelist-list': () => 'whitelist list',
}

type OutputStream = 'stdout' | 'stderr'
type LogSegment = { handle: FileHandle; index: number; size: number }
type ManagedProcess = {
  child: ChildProcessWithoutNullStreams
  profile: {javaMajor:number|null;javaVersion:string|null;minMemoryMb:number;maxMemoryMb:number;jvmOptions:import("@mmsmanager/shared").JvmOptions}
  launchId: string
  startedAt:string
  directory:string
  dirIdentity:{dev:number;ino:number}
  launchOperation:ReturnType<typeof currentProcessOperation>
  stopOperation?:ReturnType<typeof currentProcessOperation>
  cgroup:ReturnType<typeof beginCgroup>
  lastResources?:{at:string;rssBytes:number|null;cpuPercent:number|null}
  sessionId: string | null
  stopRequested: boolean
  stopDelivered?:boolean
  spawnFailed: boolean
  abandoned: boolean
  rawBacklogNotified?:boolean
  stdoutDiscard?:boolean
  stderrDiscard?:boolean
  rawLogCapNotified: boolean
  closePromise: Promise<void>
  spawnRecorded: Promise<void>
  lastHistorySampleAt?: number
  sampleTimer: NodeJS.Timeout | null
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  stdoutPending: string
  stderrPending: string
  segments: Record<OutputStream, LogSegment | null>
  writeQueues: Record<OutputStream, Promise<void>>
}
type PendingPlayerAction = {
  action: ServerPlayerAction
  username: string | null
  actorUserId: string
  submittedAt: string
  timer: NodeJS.Timeout
  resolve: (result: ServerPlayerActionResult) => void
}

export class ServerProcessError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

function isFsError(error: unknown): error is NodeJS.ErrnoException { return error instanceof Error && 'code' in error }
function severityFor(line: string, stream: OutputStream): 'info' | 'warn' | 'error' | 'debug' {
  if (/\b(error|exception|fatal|failed)\b/i.test(line)) return 'error'
  if (/\b(warn|warning)\b/i.test(line)) return 'warn'
  if (/\b(debug|trace)\b/i.test(line)) return 'debug'
  return stream === 'stderr' ? 'warn' : 'info'
}

function parsePlayerList(line: string): string[] | null {
  const body = serverReplyBody(line)
  if(body===null)return null
  const match = /^There are (\d+) of a max of (\d+) players online:\s*(.*)$/.exec(body)
  if (!match) return null
  const count = Number(match[1])
  const maximum = Number(match[2])
  if (!Number.isInteger(count) || !Number.isInteger(maximum) || count < 0 || count > 500 || maximum < count) return null
  const names = match[3] ? match[3].split(',').map((name) => name.trim()) : []
  if (names.length !== count || new Set(names).size !== names.length || names.some((name) => !/^[A-Za-z0-9_]{3,16}$/.test(name))) return null
  return names
}

function serverReplyBody(line:string) {
  // Do not interpret chat, plugin markers or arbitrary substrings as vanilla feedback.
  return /^(?:\[(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\] )?\[Server thread\/INFO\]: (.*)$/.exec(line)?.[1]
    ?? /^\[(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d INFO\]: (.*)$/.exec(line)?.[1] ?? null
}

function confirmsPlayerAction(action: ServerPlayerAction, username: string | null, line: string): boolean {
  const body=serverReplyBody(line); if(body===null)return false
  if (action === 'whitelist-list') return /^(?:There are \d+ whitelisted (?:players|player\(s\)): [A-Za-z0-9_, ]+|There are no whitelisted players\.?)$/.test(body)
  if (!username) return false
  const name = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns: Record<Exclude<ServerPlayerAction, 'whitelist-list'>, RegExp> = {
    kick: new RegExp(`Kicked ${name}(?: from the game$|: .+)`, 'i'),
    ban: new RegExp(`Banned ${name}(?:: .+|$)`, 'i'),
    pardon: new RegExp(`(?:Unbanned|Pardoned player) ${name}$`, 'i'),
    op: new RegExp(`Made ${name} a server operator$`, 'i'),
    deop: new RegExp(`Made ${name} no longer a server operator$`, 'i'),
    'whitelist-add': new RegExp(`Added ${name} to the whitelist$`, 'i'),
    'whitelist-remove': new RegExp(`Removed ${name} from the whitelist$`, 'i'),
  }
  return new RegExp('^(?:'+patterns[action].source+')','i').test(body)
}

async function readBootId(): Promise<string> {
  return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
}

async function readProcessStartMarker(pid: number): Promise<string | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close < 0) return null
    const fields = stat.slice(close + 1).trim().split(/\s+/)
    return fields[19] && /^\d+$/.test(fields[19]) ? fields[19] : null
  } catch (error) {
    if (isFsError(error) && error.code === 'ENOENT') return null
    throw error
  }
}

async function readProcessRssBytes(pid: number): Promise<number | null> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8')
    const kib = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1]
    const bytes = kib === undefined ? NaN : Number(kib) * 1024
    return Number.isSafeInteger(bytes) ? bytes : null
  } catch (error) {
    if (isFsError(error) && error.code === 'ENOENT') return null
    return null
  }
}

async function readProcessCpuSnapshot(pid: number): Promise<{ marker: string; processTicks: number; systemTicks: number } | null> {
  try {
    const [stat, systemStat] = await Promise.all([readFile(`/proc/${pid}/stat`, 'utf8'), readFile('/proc/stat', 'utf8')])
    return parseCpuCounters(stat, systemStat)
  } catch { return null }
}

export class ServerProcessManager {
  private readonly lastExits=new Map<string,ProcessExitSummary|undefined>()
  private rememberExit(id:string,value:ProcessExitSummary|undefined){
    if(this.lastExits.size>=256&&!this.lastExits.has(id))this.lastExits.delete(this.lastExits.keys().next().value!)
    this.lastExits.set(id,value)
  }
  private lastExit(id:string) {
    if(!this.lastExits.has(id)){
      const row=this.db.get<{detail:string}>(sql`SELECT detail FROM local_server_events WHERE server_id=${id}
        AND action IN ('server-stopped','server-crashed','server-process-recovery','server-unmanaged-process-cleared')
        ORDER BY occurred_at DESC,id DESC LIMIT 1`)
      this.rememberExit(id,readExitSummary(row?.detail))
    }
    return this.lastExits.get(id)
  }
  private readonly children = new Map<string, ManagedProcess>()
  private readonly starting = new Set<string>()
  private readonly lifecycleOperations = new Set<string>()
  private readonly fileMutations = new Set<string>()
  private readonly cpuSampler = new ProcessCpuSampler(readProcessCpuSnapshot)
  private readonly playerQueries = new Map<string, { promise: Promise<ServerPlayerList>; resolve: (value: ServerPlayerList) => void; timer: NodeJS.Timeout }>()
  private readonly playerActions = new Map<string, PendingPlayerAction[]>()
  private readonly logsDirectory: string
  private readonly commandTimes = new Map<string, number[]>()
  private bootId = ''
  private rawLogQueue: Promise<void> = Promise.resolve()
  private totalRawLogBytes = 0
  private rawPendingBytes = 0

  private requireStoppedEvidence = false
  requirePositiveStoppedEvidence() { this.requireStoppedEvidence = true }
  private nodeDataGuard?: (id:string)=>boolean
  setDataRecoveryGuard(guard:(id:string)=>boolean){this.nodeDataGuard=guard}
  private requireNoPendingWorldOperation(serverId: string): void {
    if(this.nodeDataGuard?.(serverId))throw new ServerProcessError('DATA_RECOVERY_REQUIRED','Inspect the node data operation before changing or starting this server.')
    const pending = this.db.select({ id: localServerWorldOperations.id }).from(localServerWorldOperations)
      .where(and(eq(localServerWorldOperations.serverId, serverId), sql`${localServerWorldOperations.status} IN ('prepared', 'recovery-required')`)).get()
    if (pending || this.db.select({ id: worldTrash.id }).from(worldTrash).where(and(eq(worldTrash.serverId, serverId), eq(worldTrash.pending, true))).get()) throw new ServerProcessError('SERVER_WORLD_RECOVERY_REQUIRED', 'A world operation needs recovery before this server can be changed or started.')
  }

  constructor(
    private readonly db: AppDatabase,
    private readonly servers: ServerRegistry,
    private readonly now: () => number = Date.now,
    private readonly waits: { stopTimeoutMs?: number; readinessTimeoutMs?: number; shutdownTimeoutMs?: number } = {},
    private readonly javaRuntimes?: JavaRuntimeRegistry,
  ) {
    this.logsDirectory = join(servers.dataDirectory, 'server-logs')
  }

  async prepare(): Promise<void> {
    await mkdir(this.logsDirectory, { recursive: true, mode: 0o700 })
    const directoryStat = await lstat(this.logsDirectory)
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('The private server log directory must be a real directory.')
    await chmod(this.logsDirectory, 0o700)
    for (const entry of await readdir(this.logsDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const stat = await lstat(join(this.logsDirectory, entry.name))
      if (stat.isFile() && !stat.isSymbolicLink()) this.totalRawLogBytes += stat.size
    }
    this.totalRawLogBytes = Math.min(this.totalRawLogBytes, MAX_TOTAL_RAW_LOG_BYTES)
    this.bootId = await readBootId()
    const rows = this.db.select().from(localServerRuntime).all()
    for (const row of rows) {
      if (row.status === 'stopped' || row.status === 'crashed' || row.status === 'error' || row.status === 'external/unmanaged') continue
      const marker = row.processPid ? await readProcessStartMarker(row.processPid) : null
      if (!row.processPid || !row.processStartMarker || !row.processBootId) {
        const at = new Date(this.now()).toISOString()
        await this.updateRuntime(row.serverId, { status: 'external/unmanaged', errorMessage: 'The previous process identity is incomplete after the API restart. MMSManager did not adopt or control it.' })
        finishServerSession(this.db, row.serverId, at, 'interrupted')
        recordStructuredServerEvent(this.db, { serverId: row.serverId, occurredAt: at, category: 'server', eventType: 'server_session_interrupted', description: 'The API restarted before the owned server session could be reconciled.', confidence: 'medium', source: 'panel-process' }, this.now)
        await this.event(row.serverId, null, 'server-process-externalized', 'failure', 'The previous process identity could not be verified after the API restart.')
        continue
      }
      if (marker && marker === row.processStartMarker && row.processBootId === this.bootId) {
        const at = new Date(this.now()).toISOString()
        await this.updateRuntime(row.serverId, {
          status: 'external/unmanaged', errorMessage: 'The API restarted while this process was running. MMSManager did not adopt or control it.',
        })
        finishServerSession(this.db, row.serverId, at, 'interrupted')
        recordStructuredServerEvent(this.db, { serverId: row.serverId, occurredAt: at, category: 'server', eventType: 'server_session_interrupted', description: 'The API restarted while the server process remained unmanaged.', confidence: 'high', source: 'panel-process' }, this.now)
        await this.event(row.serverId, null, 'server-process-externalized', 'success', 'The previous panel process is running without an active MMSManager process handle.')
      } else {
        const at = new Date(this.now()).toISOString()
        await this.updateRuntime(row.serverId, {
          status: 'crashed', processPid: null, processStartMarker: null, processBootId: null, processPort: null,
          lastExitCode: null, exitCodeUnavailable: true, errorMessage: 'The previously managed process is no longer present after the API restart.',
        })
        finishServerSession(this.db, row.serverId, at, 'crashed')
        recordStructuredServerEvent(this.db, { serverId: row.serverId, occurredAt: at, category: 'server', eventType: 'server_crashed', description: 'The previously owned process was no longer present after the API restarted.', confidence: 'high', source: 'panel-process' }, this.now)
        const exit:ProcessExitSummary={reason:'disappeared',signal:null,endedAt:at}
        this.rememberExit(row.serverId,exit)
        await this.event(row.serverId,null,'server-process-recovery','failure',JSON.stringify({exit,exitCode:null,pid:row.processPid,startTicks:row.processStartMarker,startedAt:row.startedAt,lastState:row.status,stopRequested:row.status==='stopping'?true:null,observedAfterRestart:true}))
      }
    }
  }

  listPublicStatuses(): Map<string, ServerRuntime['status']> {
    const result = new Map<string, ServerRuntime['status']>()
    for (const server of this.db.select().from(localServers).all()) {
      const row = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, server.id)).get()
      result.set(server.id, server.source === 'imported' || !server.managed ? 'external/unmanaged' : row?.status ?? 'stopped')
    }
    return result
  }

  async get(serverId: string, ownedTelemetry = false): Promise<ServerRuntime> {
    const server = this.serverRow(serverId)
    const row = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    const status: ServerRuntime['status'] = server.source === 'imported' || !server.managed
      ? 'external/unmanaged'
      : row?.status ?? 'stopped'
    const startedAt = row?.startedAt ?? null
    let uptimeSeconds = startedAt && ['starting', 'running', 'stopping', 'external/unmanaged'].includes(status)
      ? Math.max(0, (this.now() - Date.parse(startedAt)) / 1000)
      : null
    const owned = this.children.get(serverId)
    let memoryRssBytes: number | null = null
    let cpuPercent: number | null = null
    let cpuSampleState: NonNullable<ServerRuntime['cpuSampleState']> = ['running', 'starting', 'stopping'].includes(status) ? 'unavailable' : 'inactive'
    let verifiedOwnedProcess = false
    if (row?.processPid && row.processStartMarker && row.processBootId === this.bootId) {
      const marker = await readProcessStartMarker(row.processPid).catch(() => null)
      if (marker === row.processStartMarker) {
        verifiedOwnedProcess = true
        memoryRssBytes = await readProcessRssBytes(row.processPid)
        const reading = await this.cpuSampler.sample(serverId, row.processPid, marker)
        cpuPercent = reading.cpuPercent
        cpuSampleState = reading.cpuSampleState
        // RSS comes from a second /proc file; bracket the read as well as the CPU sample.
        if (await readProcessStartMarker(row.processPid).catch(() => null) !== marker) {
          verifiedOwnedProcess = false; memoryRssBytes = null; cpuPercent = null; cpuSampleState = 'unavailable'
        }
      }
    }
    if (!verifiedOwnedProcess) this.cpuSampler.clear(serverId)
    if(verifiedOwnedProcess && owned && this.children.get(serverId)===owned && (memoryRssBytes!==null||cpuPercent!==null)){
      owned.lastResources={at:new Date(this.now()).toISOString(),rssBytes:memoryRssBytes,cpuPercent}
    }
    const sampledAt = performance.now()
    if (status === 'running' && verifiedOwnedProcess && owned && this.children.get(serverId) === owned && memoryRssBytes !== null
      && sampledAt - (owned.lastHistorySampleAt ?? -Infinity) >= 1_000) {
      owned.lastHistorySampleAt = sampledAt
      recordServerResourceSample(this.db, serverId, new Date(this.now()).toISOString(), { cpuPercent, memoryRssBytes, uptimeSeconds })
    }
    const portConfiguration = await this.servers.getPortConfiguration(serverId)
    if (ownedTelemetry && (!verifiedOwnedProcess || !owned || owned.child.exitCode !== null || owned.child.signalCode !== null
      || owned.child.pid !== row?.processPid || this.children.get(serverId) !== owned)) {
      // Only a live, owned game may contribute process observations. Persistent status alone
      // is never authority to infer uptime across a lost process handle or reused PID.
      cpuPercent = null; memoryRssBytes = null; uptimeSeconds = null
    }
    const processPort = row && ['starting', 'running', 'stopping', 'external/unmanaged'].includes(row.status) ? row.processPort ?? null : null
    const processPortUnknown = Boolean(server.source === 'created' && server.managed && row && ['running', 'external/unmanaged'].includes(row.status) && processPort === null)
    return {
      serverId,
      status,
      startedAt,
      uptimeSeconds,
      memoryRssBytes,
      cpuPercent, cpuSampleState,
      ready: status === 'running',
      playersOnline: null,
      eula: server.eula,
      configuredPort: portConfiguration.port,
      processPort,
      portStatus: portConfiguration.status,
      portErrorCode: portConfiguration.errorCode,
      restartRequired: Boolean(row?.restartRequired || processPortUnknown || (processPort !== null && processPort !== portConfiguration.port)),
      lastExitCode: row?.lastExitCode ?? null,
      lastExit:this.lastExit(serverId),
      lastExitStatus: row?.lastExitCode != null ? 'code' : row?.exitCodeUnavailable ? 'unavailable' : 'none',
      errorMessage: row?.errorMessage ?? null,
      ...(this.fileMutations.has(serverId) ? { maintenancePending: true as const } : {}),
    }
  }

  launchProfile(serverId:string){const child=this.children.get(serverId);return child && !child.abandoned && child.child.exitCode===null && child.child.signalCode===null ? child.profile : null}
  ownedSession(serverId:string):string|null {
    const p=this.children.get(serverId)
    return p && !p.abandoned && !p.stopRequested && p.child.exitCode===null && p.child.signalCode===null &&
      p.child.stdin.writable && !p.child.stdin.destroyed ? p.sessionId : null
  }

  async consoleSessions(serverId: string): Promise<ServerConsoleSession[]> {
    this.serverRow(serverId)
    const rows = this.db.select({
      id: localServerSessions.id,
      startedAt: localServerSessions.startedAt,
      endedAt: localServerSessions.endedAt,
      outcome: localServerSessions.outcome,
      entryCount: count(localServerConsoleEntries.id),
      oldestEntryId: min(localServerConsoleEntries.id),
      latestEntryId: max(localServerConsoleEntries.id),
    }).from(localServerSessions).leftJoin(localServerConsoleEntries, eq(localServerConsoleEntries.sessionId, localServerSessions.id))
      .where(eq(localServerSessions.serverId, serverId)).groupBy(localServerSessions.id)
      .orderBy(desc(localServerSessions.startedAt)).limit(100).all()
    const sessions: ServerConsoleSession[] = rows
      .filter((row) => Number(row.entryCount) > 0 || row.endedAt === null)
      .map((row) => ({
        id: row.id,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        outcome: row.outcome,
        entryCount: Number(row.entryCount),
        oldestEntryId: row.oldestEntryId === null ? null : Number(row.oldestEntryId),
        latestEntryId: row.latestEntryId === null ? null : Number(row.latestEntryId),
        live: row.endedAt === null && this.ownedSession(serverId) === row.id,
      }))
    const legacy = this.db.select({
      entryCount: count(localServerConsoleEntries.id),
      startedAt: min(localServerConsoleEntries.occurredAt),
      endedAt: max(localServerConsoleEntries.occurredAt),
      oldestEntryId: min(localServerConsoleEntries.id),
      latestEntryId: max(localServerConsoleEntries.id),
    }).from(localServerConsoleEntries).where(and(
      eq(localServerConsoleEntries.serverId, serverId), isNull(localServerConsoleEntries.sessionId),
    )).get()
    if (legacy && Number(legacy.entryCount) > 0 && legacy.startedAt && legacy.endedAt) {
      sessions.push({
        id: 'legacy', startedAt: legacy.startedAt, endedAt: legacy.endedAt, outcome: 'legacy',
        entryCount: Number(legacy.entryCount), oldestEntryId: legacy.oldestEntryId === null ? null : Number(legacy.oldestEntryId),
        latestEntryId: legacy.latestEntryId === null ? null : Number(legacy.latestEntryId), live: false,
      })
    }
    return sessions.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt)).slice(0, 101)
  }

  async console(serverId: string, after: number, limit: number, sessionId: string | null = null, before?: number, forward=false): Promise<{ sessionId: string | null; entries: ServerConsoleEntry[]; nextAfter: number | null; olderThan: number | null }> {
    this.serverRow(serverId)
    if (sessionId && sessionId !== 'legacy') {
      const session = this.db.select({ id: localServerSessions.id }).from(localServerSessions)
        .where(and(eq(localServerSessions.serverId, serverId), eq(localServerSessions.id, sessionId))).get()
      if (!session) throw new ServerProcessError('CONSOLE_SESSION_NOT_FOUND', 'The selected console session was not found for this server.')
    }
    const filters = [eq(localServerConsoleEntries.serverId, serverId)]
    if (sessionId === 'legacy') filters.push(isNull(localServerConsoleEntries.sessionId))
    else if (sessionId) filters.push(eq(localServerConsoleEntries.sessionId, sessionId))
    if (before !== undefined) filters.push(lt(localServerConsoleEntries.id, before))
    else if (after > 0) filters.push(gt(localServerConsoleEntries.id, after))
    const descending = before !== undefined || (!forward && after === 0)
    const rows = this.db.select().from(localServerConsoleEntries).where(and(...filters))
      .orderBy(descending ? desc(localServerConsoleEntries.id) : asc(localServerConsoleEntries.id)).limit(limit + 1).all()
    const more = rows.length > limit
    const selected = rows.slice(0, limit)
    if (descending) selected.reverse()
    const entries = selected.map((row) => ({ id: row.id, occurredAt: row.occurredAt, source: row.source, severity: row.severity, message: row.message }))
    return {
      sessionId,
      entries,
      nextAfter: !descending && more ? entries.at(-1)?.id ?? null : null,
      olderThan: descending && more ? entries[0]?.id ?? null : null,
    }
  }

  async players(serverId: string): Promise<ServerPlayerList> {
    const server = this.serverRow(serverId)
    const unavailable = (reason: string): ServerPlayerList => ({ serverId, state: 'unavailable', source: 'unavailable', sampledAt: null, names: [], reason })
    if (server.source !== 'created' || !server.managed) return unavailable('Imported folders have no panel-owned console.')
    const managed = this.children.get(serverId)
    const status = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()?.status
    if (!managed || status !== 'running') return unavailable('An owned, ready process is required for an authoritative player list.')
    const existing = this.playerQueries.get(serverId)
    if (existing) return existing.promise
    let resolveQuery!: (value: ServerPlayerList) => void
    const promise = new Promise<ServerPlayerList>((resolve) => { resolveQuery = resolve })
    const timer = setTimeout(() => {
      this.playerQueries.delete(serverId)
      resolveQuery(unavailable('The owned process did not return a recognized list response in time.'))
    }, 2_500)
    timer.unref()
    this.playerQueries.set(serverId, { promise, resolve: resolveQuery, timer })
    managed.child.stdin.write('list\n', (error) => {
      if (!error) return
      const pending = this.playerQueries.get(serverId)
      if (!pending) return
      clearTimeout(pending.timer)
      this.playerQueries.delete(serverId)
      pending.resolve(unavailable('The list command could not be written to the owned process.'))
    })
    return promise
  }

  async playerAction(serverId: string, actorUserId: string, action: ServerPlayerAction, username: string | null, expectedSession?: string): Promise<ServerPlayerActionResult> {
    if (action === 'whitelist-list' ? username !== null : !username || !/^[A-Za-z0-9_]{3,16}$/.test(username)) throw new ServerProcessError('INVALID_PLAYER_NAME', 'Use a valid Minecraft username of 3 to 16 letters, numbers, or underscores.')
    if ((this.playerActions.get(serverId)?.length ?? 0)>0) throw new ServerProcessError('PLAYER_ACTION_BUSY','Another player action is awaiting confirmation.')
    const command = PLAYER_ACTION_COMMANDS[action]
    if (!command) throw new ServerProcessError('PLAYER_ACTION_UNSUPPORTED', 'This player action is not supported.')
    const submittedAt = new Date(this.now()).toISOString()
    let resolveAction!: (result: ServerPlayerActionResult) => void
    const response = new Promise<ServerPlayerActionResult>((resolve) => { resolveAction = resolve })
    const pending: PendingPlayerAction = {
      action, username, actorUserId, submittedAt,
      timer: setTimeout(() => this.finishPlayerAction(serverId, pending, false), 3_000),
      resolve: resolveAction,
    }
    pending.timer.unref()
    const actions = this.playerActions.get(serverId) ?? []
    actions.push(pending)
    this.playerActions.set(serverId, actions)
    try {
      await this.sendCommand(serverId, actorUserId, command(username), expectedSession)
    } catch (error) {
      this.finishPlayerAction(serverId, pending, false)
      throw error
    }
    return response
  }

  /** Serializes safe server-file changes against start/stop and proves the running child is owned here. */
  async withServerFileMutation<T>(serverId: string, operation: (running: boolean) => Promise<T>): Promise<T> {
    const { running, release } = this.acquireServerFileOperation(serverId)
    try { return await operation(running) } finally { release() }
  }

  /** Holds the file-operation lock until the caller closes its stream. */
  acquireServerFileOperation(serverId: string): { running: boolean; release: () => void } {
    if (this.lifecycleOperations.has(serverId) || this.starting.has(serverId) || this.fileMutations.has(serverId)) throw new ServerProcessError('SERVER_FILE_BUSY', 'Another server lifecycle or file operation is already in progress.')
    this.requireNoPendingWorldOperation(serverId)
    const server = this.serverRow(serverId)
    this.requirePanelManaged(server)
    const runtime = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    const running = runtime?.status === 'running'
    const owned = this.children.get(serverId)
    if (running && (!owned || owned.stopRequested)) throw new ServerProcessError('PROCESS_NOT_OWNED', 'File changes require a stopped server or a ready process currently owned by MMSManager.')
    if (!running && ![undefined, 'stopped', 'crashed', 'error'].includes(runtime?.status)) {
      throw new ServerProcessError('SERVER_FILE_BUSY', `File changes are unavailable while the server is ${runtime?.status ?? 'unavailable'}.`)
    }
    this.fileMutations.add(serverId)
    let released = false
    return { running, release: () => {
      if (released) return
      released = true
      this.fileMutations.delete(serverId)
    } }
  }

  /** Holds the shared start/file-operation lock and permits archive work only for a known stopped managed server. */
  async withStoppedServerOperation<T>(serverId: string, operation: () => Promise<T>, allowPendingRestore = false): Promise<T> {
    const release = await this.acquireStoppedServerOperation(serverId, allowPendingRestore)
    try { return await operation() } finally { release() }
  }

  /** Holds the stopped-server lock until a streaming caller explicitly releases it. */
  async acquireStoppedServerOperation(serverId: string, allowPendingRestore = false, allowPendingWorld = false): Promise<() => void> {
    if (this.lifecycleOperations.has(serverId) || this.starting.has(serverId) || this.fileMutations.has(serverId)) throw new ServerProcessError('SERVER_FILE_BUSY', 'Another server lifecycle or file operation is already in progress.')
    if (!allowPendingWorld) this.requireNoPendingWorldOperation(serverId)
    const server = this.serverRow(serverId)
    this.requirePanelManaged(server)
    this.fileMutations.add(serverId)
    try {
      const runtime = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if ((this.requireStoppedEvidence && !runtime) || (runtime && runtime.status !== 'stopped')) {
        throw new ServerProcessError('SERVER_NOT_STOPPED', `Backup and restore require a stopped server; its current state is ${runtime?.status ?? 'unknown'}.`)
      }
      if (this.children.has(serverId) || this.starting.has(serverId)) {
        throw new ServerProcessError('SERVER_NOT_STOPPED', 'Backup and restore require a stopped server with no owned process.')
      }
      if (!allowPendingRestore) {
        const unresolved = this.db.select({ id: localServerBackupRestores.id }).from(localServerBackupRestores)
          .where(and(eq(localServerBackupRestores.serverId, serverId), sql`${localServerBackupRestores.status} IN ('prepared', 'recovery-required')`)).get()
        if (unresolved) throw new ServerProcessError('SERVER_RESTORE_RECOVERY_REQUIRED', 'A previous restore needs recovery before another backup operation can run.')
      }
      let released = false
      return () => {
        if (released) return
        released = true
        this.fileMutations.delete(serverId)
      }
    } catch (error) {
      this.fileMutations.delete(serverId)
      throw error
    }
  }

  /** Serializes a server removal against start, process lifecycle, file, backup, and restore operations. */
  async withServerRemoval<T>(serverId: string, mode: 'unregister' | 'permanent', operation: (server: ReturnType<ServerProcessManager['serverRow']>) => Promise<T>): Promise<T> {
    if (this.lifecycleOperations.has(serverId) || this.starting.has(serverId) || this.fileMutations.has(serverId)) {
      throw new ServerProcessError('SERVER_OPERATION_BUSY', 'A server start, process, file, backup, or restore operation is still active.')
    }
    this.requireNoPendingWorldOperation(serverId)
    if (this.db.select({id:worldTrash.id}).from(worldTrash).where(and(eq(worldTrash.serverId,serverId),eq(worldTrash.phase,'available'))).get()) {
      throw new ServerProcessError('SERVER_WORLD_TRASH_NOT_EMPTY', 'Restore or permanently delete the worlds in trash before removing this server.')
    }
    const server = this.serverRow(serverId)
    if (server.removedAt) throw new ServerProcessError('SERVER_NOT_FOUND', 'This server has already been removed from the active inventory.')
    if (mode === 'permanent' && (server.source !== 'created' || !server.managed)) {
      throw new ServerProcessError('SERVER_DELETE_UNMANAGED', 'Only a panel-managed server folder can be permanently deleted. Imported folders can only be unregistered.')
    }
    if (server.source === 'created' && server.managed) {
      const runtime = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (runtime?.status !== undefined && runtime.status !== 'stopped') {
        throw new ServerProcessError('SERVER_NOT_STOPPED', 'Stop the panel-owned server and confirm it is stopped before removing it.')
      }
      if (this.children.has(serverId) || this.starting.has(serverId)) {
        throw new ServerProcessError('SERVER_NOT_STOPPED', 'MMSManager still has a process handle for this server.')
      }
      if (mode === 'permanent' && runtime?.status && !['stopped', 'crashed', 'error'].includes(runtime.status)) {
        throw new ServerProcessError('SERVER_NOT_STOPPED', 'The server is not in a confirmed stopped state.')
      }
    }
    this.lifecycleOperations.add(serverId)
    this.fileMutations.add(serverId)
    try { return await operation(server) }
    finally {
      this.fileMutations.delete(serverId)
      this.lifecycleOperations.delete(serverId)
    }
  }

  /** Serializes re-registration against process and file operations without starting the server. */
  async withUnregisteredServerRestore<T>(serverId: string, operation: (server: ReturnType<ServerProcessManager['serverRow']>) => Promise<T>): Promise<T> {
    if (this.lifecycleOperations.has(serverId) || this.starting.has(serverId) || this.fileMutations.has(serverId)) {
      throw new ServerProcessError('SERVER_OPERATION_BUSY', 'A server process or file operation is still active.')
    }
    const server = this.serverRow(serverId)
    if (!server.removedAt) throw new ServerProcessError('SERVER_NOT_UNREGISTERED', 'This server is already present in the active inventory.')
    if (this.children.has(serverId) || this.starting.has(serverId)) throw new ServerProcessError('SERVER_NOT_STOPPED', 'The unregistered server still has an owned process.')
    if (server.source === 'created' && server.managed) {
      const runtime = this.db.select({ status: localServerRuntime.status }).from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (runtime?.status !== 'stopped') throw new ServerProcessError('SERVER_NOT_STOPPED', 'Confirm the managed server is stopped before restoring it to the inventory.')
    }
    this.lifecycleOperations.add(serverId)
    this.fileMutations.add(serverId)
    try { return await operation(server) }
    finally {
      this.fileMutations.delete(serverId)
      this.lifecycleOperations.delete(serverId)
    }
  }

  async start(serverId: string, actorUserId: string): Promise<ServerRuntime> {
    if (this.fileMutations.has(serverId)) throw new ServerProcessError('SERVER_FILE_BUSY', 'A server file operation is in progress.')
    if (this.starting.has(serverId)) throw new ServerProcessError('SERVER_ALREADY_STARTING', 'A start request is already being processed for this server.')
    if (this.lifecycleOperations.has(serverId)) throw new ServerProcessError('SERVER_OPERATION_BUSY', 'Another lifecycle operation is already in progress for this server.')
    this.requireNoPendingWorldOperation(serverId)
    this.lifecycleOperations.add(serverId)
    this.starting.add(serverId)
    try {
      return await this.startReserved(serverId, actorUserId)
    } finally {
      this.starting.delete(serverId)
      this.lifecycleOperations.delete(serverId)
    }
  }

  private async startReserved(serverId: string, actorUserId: string | null): Promise<ServerRuntime> {
    let server = this.serverRow(serverId)
    this.requirePanelManaged(server)
    if (server.eula !== 'accepted') throw new ServerProcessError('EULA_NOT_ACCEPTED', 'Accept the Minecraft EULA in the installation flow before starting this server.')
    await this.servers.refreshPortConfigurations(true)
    const portConfiguration = await this.servers.getPortConfiguration(serverId)
    if (portConfiguration.status !== 'valid' || portConfiguration.port === null) {
      const message = portConfiguration.errorCode === 'PORT_FILE_MISSING' ? 'server.properties is missing; the configured game port is unavailable.'
        : portConfiguration.errorCode === 'PORT_FILE_UNREADABLE' ? 'server.properties could not be read safely; the configured game port is unavailable.'
          : portConfiguration.errorCode === 'PORT_PROPERTY_MISSING' ? 'server.properties does not define server-port.'
            : 'server.properties contains an invalid server-port value.'
      throw new ServerProcessError('PORT_CONFIGURATION_INVALID', message)
    }
    const configuredPort = portConfiguration.port
    server = { ...server, port: configuredPort }
    const unresolvedRestore = this.db.select({ id: localServerBackupRestores.id }).from(localServerBackupRestores)
      .where(and(eq(localServerBackupRestores.serverId, serverId), sql`${localServerBackupRestores.status} IN ('prepared', 'recovery-required')`)).get()
    if (unresolvedRestore) throw new ServerProcessError('SERVER_RESTORE_RECOVERY_REQUIRED', 'This server cannot start until its pending restore operation is recovered.')
    if (this.children.has(serverId)) throw new ServerProcessError('SERVER_ALREADY_RUNNING', 'MMSManager already owns a process for this server.')
    const existing = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    if (existing && !['stopped', 'crashed', 'error'].includes(existing.status)) {
      throw new ServerProcessError('SERVER_STATE_CONFLICT', existing.status === 'external/unmanaged'
        ? 'This process is unmanaged after an API restart. Confirm it has stopped before starting another process.'
        : `The server is currently ${existing.status}.`)
    }
    let jvmOptions: unknown
    try { jvmOptions = JSON.parse(server.jvmOptionsJson) } catch { throw new ServerProcessError('RUNTIME_OPTIONS_CORRUPT', 'Saved JVM options could not be read safely.') }
    const parsedJvmOptions = jvmOptionsSchema.safeParse(jvmOptions)
    if (!parsedJvmOptions.success) throw new ServerProcessError('RUNTIME_OPTIONS_CORRUPT', 'Saved JVM options are outside the supported typed format.')
    server = await this.resolveJavaForStart(server, parsedJvmOptions.data)
    if (!server.javaPath || (!server.jarName && !isNativeLoader(server.loader))) throw new ServerProcessError('SERVER_CONFIGURATION_MISSING', 'Choose a verified Java runtime and server JAR before starting.')
    if (parsedJvmOptions.data.collector === 'zgc' && (server.javaMajor ?? 0) < 17) {
      throw new ServerProcessError('JVM_OPTION_INCOMPATIBLE', 'ZGC requires Java 17 or newer.')
    }
    const directory = resolve(server.directory)
    const root = await realpath(this.servers.managedRoot)
    if (dirname(directory) !== root || await realpath(directory).catch(() => '') !== directory) {
      throw new ServerProcessError('SERVER_DIRECTORY_REJECTED', 'This server is not a safe direct child of the managed root.')
    }
    let launch: Awaited<ReturnType<typeof resolveNativeLaunch>> | { kind: 'jar'; jarName: string }
    try {
      launch = isNativeLoader(server.loader)
        ? await resolveNativeLaunch(directory, server.loader, server.jarName)
        : { kind: 'jar', jarName: server.jarName! }
    } catch {
      throw new ServerProcessError('NATIVE_LOADER_CONFIGURATION_INVALID', 'The Forge or NeoForge launch files are missing, ambiguous or unsafe. No process was started.')
    }
    if (launch.kind === 'jar') {
      const jarPath = join(directory, launch.jarName)
      const jarStat = await lstat(jarPath).catch(() => null)
      if (!jarStat?.isFile() || jarStat.isSymbolicLink()) throw new ServerProcessError('SERVER_JAR_MISSING', 'The managed server JAR is missing or unsafe.')
    }
    const javaStat = await lstat(server.javaPath).catch(() => null)
    if ((!javaStat?.isFile() && !javaStat?.isSymbolicLink()) || javaStat?.isDirectory()) throw new ServerProcessError('JAVA_NOT_EXECUTABLE', 'The selected Java executable is missing or unsafe.')
    await access(server.javaPath, constants.X_OK).catch(() => { throw new ServerProcessError('JAVA_NOT_EXECUTABLE', 'The selected Java executable is not executable.') })
    const portConflict = await this.servers.findPortConflict(serverId, configuredPort)
    if (portConflict) throw new ServerProcessError('PORT_CONFLICT', `Game port ${configuredPort} is also configured for “${portConflict.name}”.`)
    if (!await isLoopbackPortAvailable(configuredPort)) throw new ServerProcessError('PORT_IN_USE', `Local port ${configuredPort} is already in use.`)

    const dirIdentity=await lstat(directory)
    const launchId = randomUUID()
    this.cpuSampler.clear(serverId)
    const at = new Date(this.now()).toISOString()
    finishServerSession(this.db, serverId, at, 'interrupted')
    await this.writeRuntime(serverId, {
      status: 'starting', processPid: null, processStartMarker: null, processBootId: null, processPort: configuredPort,
      startedAt: at, updatedAt: at, errorMessage: null,
    })
    await this.event(serverId, actorUserId, 'server-start-requested', 'success', 'A panel-owned server process start was requested.')

    const args = jvmArguments({ minMemoryMb: server.minMemoryMb, maxMemoryMb: server.maxMemoryMb, jvmOptions: parsedJvmOptions.data }, server.jarName ?? 'server.jar', launch)
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(server.javaPath, args, {
        cwd: directory,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: this.servers.dataDirectory },
      })
    } catch {
      await this.failStart(serverId, actorUserId, 'JAVA_SPAWN_FAILED', 'Java could not be started with the selected executable.')
      throw new ServerProcessError('JAVA_SPAWN_FAILED', 'Java could not be started with the selected executable.')
    }
    const managed: ManagedProcess = {
      startedAt:at,directory,dirIdentity,launchOperation:currentProcessOperation({kind:'panel',action:'start',id:null}),cgroup:Promise.resolve(null),
      profile:{javaMajor:server.javaMajor,javaVersion:this.javaRuntimes?.list().find(j=>j.path===server.javaPath)?.version??null,minMemoryMb:server.minMemoryMb,maxMemoryMb:server.maxMemoryMb,jvmOptions:parsedJvmOptions.data}, child, launchId, sessionId: null, stopRequested: false, spawnFailed: false, abandoned: false, rawLogCapNotified: false,
      closePromise: Promise.resolve(), spawnRecorded: Promise.resolve(), sampleTimer: null, stdoutDecoder: new StringDecoder('utf8'), stderrDecoder: new StringDecoder('utf8'),
      stdoutPending: '', stderrPending: '', segments: { stdout: null, stderr: null },
      writeQueues: { stdout: Promise.resolve(), stderr: Promise.resolve() },
    }
    this.children.set(serverId, managed)
    managed.sampleTimer = setInterval(() => {
      if (this.children.get(serverId) === managed) void this.get(serverId).catch(() => undefined)
    }, 60_000)
    managed.sampleTimer.unref()
    managed.closePromise = new Promise<void>((resolveClose) => {
      child.once('spawn', () => {
        this.beginConsoleSession(serverId, managed)
        managed.spawnRecorded = this.recordSpawn(serverId, child.pid ?? null,managed)
      })
      child.stdout.on('data', (chunk: Buffer) => this.onOutput(serverId, managed, 'stdout', chunk))
      child.stderr.on('data', (chunk: Buffer) => this.onOutput(serverId, managed, 'stderr', chunk))
      child.once('error', () => {
        if (managed.abandoned) return
        managed.spawnFailed = true
        if (managed.sampleTimer) clearInterval(managed.sampleTimer)
        void this.failStart(serverId, actorUserId, 'JAVA_SPAWN_FAILED', 'The selected Java process failed to start.')
      })
      child.once('close', (code, signal) => {
        if (managed.abandoned) {
          if (this.children.get(serverId) === managed) this.children.delete(serverId)
          resolveClose()
          return
        }
        void this.finish(serverId,actorUserId,managed,code,signal).then(resolveClose,()=>{
          // Do not turn a failed audit/log write into an unhandled rejection in
          // the supervisor. Durable identity remains authoritative on recovery.
          console.error('MMSManager could not fully record an owned process exit.')
          resolveClose()
        })
      })
    })
    if (child.pid) {
      this.beginConsoleSession(serverId, managed)
      managed.spawnRecorded = this.recordSpawn(serverId, child.pid,managed)
    }
    const waiting = setTimeout(() => {
      const row = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (row?.status === 'starting') {
        void this.updateRuntime(serverId, { errorMessage: 'The process has not reported Minecraft readiness yet. It remains panel-owned; Stop is still available.' })
        void this.addEntry(serverId, 'system', 'warn', 'Readiness is taking longer than expected; the process remains owned by MMSManager.')
      }
    }, 60_000)
    waiting.unref()
    await managed.spawnRecorded
    return this.get(serverId)
  }

  private async resolveJavaForStart(
    server: typeof localServers.$inferSelect,
    jvmOptions: ReturnType<typeof jvmOptionsSchema.parse>,
  ): Promise<typeof localServers.$inferSelect> {
    if (!this.javaRuntimes) {
      throw new ServerProcessError('JAVA_RUNTIME_CHECK_UNAVAILABLE', 'The Java runtime registry is unavailable. No process was started.')
    }

    let runtime: JavaRuntime
    if (server.javaSelectionMode === 'auto') {
      if (server.requiredJavaMajor === null) throw new ServerProcessError('JAVA_AUTO_REQUIREMENT_UNKNOWN', 'Official Minecraft metadata does not declare a Java minimum for this installation. Automatic selection cannot choose safely.')
      let discovered: JavaRuntime[]
      try { discovered = await this.javaRuntimes.scan() } catch {
        throw new ServerProcessError('JAVA_AUTO_SCAN_UNAVAILABLE', 'Installed Java runtimes could not be checked. No process was started.')
      }
      const selection = selectAutomaticJavaRuntime(server.requiredJavaMajor, discovered)
      if (!selection.runtime) throw new ServerProcessError('JAVA_AUTO_RUNTIME_UNAVAILABLE', 'No checked installed Java runtime meets the declared minimum. No process was started.')
      runtime = selection.runtime
    } else {
      if (!server.javaPath) throw new ServerProcessError('JAVA_RUNTIME_REQUIRED', 'Select and check an installed Java runtime before starting this server.')
      try { runtime = await this.javaRuntimes.probe(server.javaPath) } catch {
        throw new ServerProcessError('JAVA_NOT_EXECUTABLE', 'The selected Java runtime could not be verified at launch. No process was started.')
      }
      const compatibility = classifyJavaMinimum(server.requiredJavaMajor, runtime.major)
      if (compatibility !== 'meets-minimum') {
        const currentFingerprint = manualJavaOverrideFingerprint({
          serverId: server.id, software: server.loader ?? server.software, serverVersion: server.version,
          declaredMinimumMajor: server.requiredJavaMajor, runtime,
        })
        if (server.javaCompatibilityOverrideHash !== currentFingerprint) {
          throw new ServerProcessError('JAVA_OVERRIDE_CONFIRMATION_REQUIRED', 'The Java version or compatibility basis changed since confirmation. Review the warning and confirm this manual choice again.')
        }
      }
    }

    const selected = { ...server, javaPath: runtime.path, javaMajor: runtime.major }
    if (server.javaPath === runtime.path && server.javaMajor === runtime.major) return selected
    const script = await updateGeneratedStartScript(
      this.servers.managedRoot, server.directory, server.startScriptSha256, runtime.path,
      { minMemoryMb: server.minMemoryMb, maxMemoryMb: server.maxMemoryMb, jvmOptions }, server.jarName ?? 'server.jar',
      isNativeLoader(server.loader) ? await resolveNativeLaunch(server.directory, server.loader, server.jarName) : undefined,
    )
    const at = new Date(this.now()).toISOString()
    this.db.update(localServers).set({ javaPath: runtime.path, javaMajor: runtime.major, startScriptSha256: script.sha256, updatedAt: at })
      .where(eq(localServers.id, server.id)).run()
    await this.event(server.id, null, 'server-java-runtime-resolved', 'success', server.javaSelectionMode === 'auto'
      ? `Automatic launch selected Java ${runtime.major} using the declared minimum Java ${server.requiredJavaMajor}.`
      : `The manually selected Java runtime was rechecked as Java ${runtime.major}.`)
    return { ...selected, startScriptSha256: script.sha256 }
  }

  async scheduledLifecycle(serverId:string, action:'start'|'stop'|'restart', actor:string){
    this.requireNoPendingWorldOperation(serverId)
    if(action==='restart')return this.restart(serverId,actor)
    if(this.fileMutations.has(serverId)||this.lifecycleOperations.has(serverId)||this.starting.has(serverId))throw new ServerProcessError('SCHEDULED_CONFLICT','Another server operation is in progress.')
    this.lifecycleOperations.add(serverId)
    try{
      if(action==='start'){await this.startReserved(serverId,actor);await this.waitForReadiness(serverId)}
      else{
        const owned=this.children.get(serverId)
        if(!owned||!this.ownedSession(serverId))throw new ServerProcessError('PROCESS_NOT_OWNED','A ready owned process is required.')
        await this.stopReserved(serverId,actor)
        await this.waitForProcessExit(serverId,owned)
        if((await this.get(serverId)).status!=='stopped')throw new ServerProcessError('SCHEDULE_EXIT_UNCONFIRMED','A clean exit could not be confirmed.')
      }
      return this.get(serverId)
    }finally{this.lifecycleOperations.delete(serverId)}
  }
  async stop(serverId: string, actorUserId: string): Promise<ServerRuntime> {
    if(this.nodeDataGuard?.(serverId))throw new ServerProcessError('DATA_RECOVERY_REQUIRED','Another data operation is pending.')
    if (this.fileMutations.has(serverId)) throw new ServerProcessError('SERVER_FILE_BUSY', 'A server file operation is in progress.')
    if (this.lifecycleOperations.has(serverId)) throw new ServerProcessError('SERVER_OPERATION_BUSY', 'Another lifecycle operation is already in progress for this server.')
    this.lifecycleOperations.add(serverId)
    try { return await this.stopReserved(serverId, actorUserId) }
    finally { this.lifecycleOperations.delete(serverId) }
  }

  private async stopReserved(serverId: string, actorUserId: string | null): Promise<ServerRuntime> {
    const server = this.serverRow(serverId)
    this.requirePanelManaged(server)
    const managed = this.children.get(serverId)
    if (!managed) {
      const row = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (row?.status === 'stopped') return this.get(serverId)
      throw new ServerProcessError(row?.status === 'external/unmanaged' ? 'PROCESS_UNMANAGED' : 'PROCESS_NOT_OWNED', 'MMSManager can stop only a process that it launched and still owns.')
    }
    if (managed.stopRequested) return this.get(serverId)
    managed.stopRequested = true
    managed.stopOperation=currentProcessOperation({kind:actorUserId?'panel':'schedule',action:'stop',id:null})
    await this.updateRuntime(serverId, { status: 'stopping', errorMessage: null })
    await this.addEntry(serverId, 'system', 'info', 'MMSManager sent the graceful stop command to its owned process.', new Date(this.now()).toISOString(), managed.sessionId)
    await this.event(serverId, actorUserId, 'server-stop-requested', 'success', 'A graceful stop was sent to the panel-owned process.')
    managed.child.stdin.write('stop\n', (error) => {
      if (error) void this.updateRuntime(serverId, { status: 'stopping', errorMessage: 'The stop request could not be written. No process was force-killed.' })
      else managed.stopDelivered=true
    })
    return this.get(serverId)
  }

  async restart(serverId: string, actorUserId: string): Promise<ServerRuntime> {
    this.requireNoPendingWorldOperation(serverId)
    if (this.fileMutations.has(serverId)) throw new ServerProcessError('SERVER_FILE_BUSY', 'A server file operation is in progress.')
    if (this.lifecycleOperations.has(serverId) || this.starting.has(serverId)) throw new ServerProcessError('SERVER_OPERATION_BUSY', 'Another lifecycle operation is already in progress for this server.')
    this.lifecycleOperations.add(serverId)
    try {
      const server = this.serverRow(serverId)
      this.requirePanelManaged(server)
      const managed = this.children.get(serverId)
      const row = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (!managed || !row || !['running', 'starting'].includes(row.status) || managed.stopRequested) {
        throw new ServerProcessError('RESTART_NOT_RUNNING', 'Restart requires a ready or starting process that MMSManager still owns.')
      }
      await this.event(serverId, actorUserId, 'server-restart-requested', 'success', 'An orchestrated stop and start was requested for the panel-owned process.')
      await withProcessOperation(currentProcessOperation({kind:actorUserId?'panel':'schedule',action:'restart',id:null}),()=>this.stopReserved(serverId,actorUserId))
      await this.waitForProcessExit(serverId, managed)
      const stopped = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (stopped?.status !== 'stopped' || this.children.has(serverId)) {
        throw new ServerProcessError('RESTART_EXIT_UNCONFIRMED', 'The owned process did not reach a confirmed stopped state. No replacement process was started.')
      }
      await withProcessOperation(currentProcessOperation({kind:actorUserId?'panel':'schedule',action:'restart',id:null}),()=>this.startReserved(serverId,actorUserId))
      await this.waitForReadiness(serverId)
      const result = await this.get(serverId)
      await this.event(serverId, actorUserId, 'server-restart-completed', 'success', 'The replacement owned process reported Minecraft readiness.')
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The restart did not complete.'
      await this.event(serverId, actorUserId, 'server-restart-failed', 'failure', message).catch(() => undefined)
      throw error
    } finally {
      this.lifecycleOperations.delete(serverId)
    }
  }

  /** Restarts only an already-ready owned child, holding the lifecycle gate through the fresh player check. */
  async restartScheduled(serverId: string, onlyWhenEmpty: boolean): Promise<ServerRuntime> {
    this.requireNoPendingWorldOperation(serverId)
    if (this.fileMutations.has(serverId)) throw new ServerProcessError('SCHEDULED_CONFLICT', 'A server file, backup, or restore operation is in progress.')
    if (this.lifecycleOperations.has(serverId) || this.starting.has(serverId)) throw new ServerProcessError('SCHEDULED_CONFLICT', 'Another server lifecycle operation is in progress.')
    this.lifecycleOperations.add(serverId)
    try {
      const server = this.serverRow(serverId)
      if (server.removedAt) throw new ServerProcessError('SCHEDULED_PENDING_REMOVAL', 'A server removal is pending.')
      try { this.requirePanelManaged(server) } catch {
        throw new ServerProcessError('SCHEDULED_UNMANAGED', 'Scheduled restarts require a panel-managed server.')
      }
      const unresolvedRestore = this.db.select({ id: localServerBackupRestores.id }).from(localServerBackupRestores)
        .where(and(eq(localServerBackupRestores.serverId, serverId), sql`${localServerBackupRestores.status} IN ('prepared', 'recovery-required')`)).get()
      if (unresolvedRestore) throw new ServerProcessError('SCHEDULED_PENDING_RESTORE', 'A restore needs recovery before this server can restart.')
      const pendingRemoval = this.db.select({ id: localServerRemovalOperations.id }).from(localServerRemovalOperations)
        .where(and(eq(localServerRemovalOperations.serverId, serverId), sql`${localServerRemovalOperations.state} IN ('prepared', 'quarantined', 'purging', 'recovery-required')`)).get()
      if (pendingRemoval) throw new ServerProcessError('SCHEDULED_PENDING_REMOVAL', 'A server removal needs recovery before this server can restart.')

      const managed = this.children.get(serverId)
      const runtime = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (!managed || !managed.sessionId || !runtime || runtime.status !== 'running' || managed.stopRequested) {
        throw new ServerProcessError('SCHEDULED_SERVER_OFFLINE', 'Only a ready, running process still owned by MMSManager can be restarted by a schedule.')
      }
      if (onlyWhenEmpty) {
        if (this.playerActions.has(serverId)) throw new ServerProcessError('SCHEDULED_PLAYER_COUNT_UNKNOWN', 'A player action is still awaiting a server response.')
        const players = await this.players(serverId)
        const sampledAt = players.sampledAt ? Date.parse(players.sampledAt) : NaN
        const age = this.now() - sampledAt
        if (players.state !== 'authoritative' || players.source !== 'owned-console-list' || !Number.isFinite(sampledAt) || age < 0 || age > 5_000) {
          throw new ServerProcessError('SCHEDULED_PLAYER_COUNT_UNKNOWN', 'A fresh authoritative player count could not be confirmed.')
        }
        if (players.names.length > 0) throw new ServerProcessError('SCHEDULED_PLAYERS_ONLINE', 'Players are still online.')
      }

      const currentRuntime = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (this.children.get(serverId) !== managed || !currentRuntime || currentRuntime.status !== 'running' || managed.stopRequested) {
        throw new ServerProcessError('SCHEDULED_SERVER_OFFLINE', 'The owned server stopped being ready before the scheduled restart began.')
      }
      return await this.restartReserved(serverId, null, managed)
    } finally {
      this.lifecycleOperations.delete(serverId)
    }
  }

  private async restartReserved(serverId: string, actorUserId: string | null, managed: ManagedProcess): Promise<ServerRuntime> {
    try {
      await this.event(serverId, actorUserId, 'server-restart-requested', 'success', actorUserId ? 'An orchestrated stop and start was requested for the panel-owned process.' : 'A scheduled orchestrated restart was requested for the panel-owned process.')
      await withProcessOperation(currentProcessOperation({kind:actorUserId?'panel':'schedule',action:'restart',id:null}),()=>this.stopReserved(serverId,actorUserId))
      await this.waitForProcessExit(serverId, managed)
      const stopped = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (stopped?.status !== 'stopped' || this.children.has(serverId)) {
        throw new ServerProcessError('RESTART_EXIT_UNCONFIRMED', 'The owned process did not reach a confirmed stopped state. No replacement process was started.')
      }
      await withProcessOperation(currentProcessOperation({kind:actorUserId?'panel':'schedule',action:'restart',id:null}),()=>this.startReserved(serverId,actorUserId))
      await this.waitForReadiness(serverId)
      const result = await this.get(serverId)
      await this.event(serverId, actorUserId, 'server-restart-completed', 'success', 'The replacement owned process reported Minecraft readiness.')
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The restart did not complete.'
      await this.event(serverId, actorUserId, 'server-restart-failed', 'failure', message).catch(() => undefined)
      throw error
    }
  }

  private async waitForProcessExit(serverId: string, managed: ManagedProcess): Promise<void> {
    const timeoutMs = this.waits.stopTimeoutMs ?? 30_000
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<'timeout'>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout('timeout'), timeoutMs)
      timer.unref()
    })
    const result = await Promise.race([managed.closePromise.then(() => 'closed' as const), timedOut])
    if (timer) clearTimeout(timer)
    if (result === 'timeout') {
      const message = `The graceful stop did not finish within ${Math.ceil(timeoutMs / 1000)} seconds. The process remains panel-owned and was not force-killed; check its console and retry after it exits.`
      await this.updateRuntime(serverId, { status: 'stopping', errorMessage: message })
      await this.addEntry(serverId, 'system', 'warn', 'Restart stopped waiting for graceful exit; the owned process was not force-killed.')
      throw new ServerProcessError('RESTART_STOP_TIMEOUT', message)
    }
  }

  private async waitForReadiness(serverId: string): Promise<void> {
    const timeoutMs = this.waits.readinessTimeoutMs ?? 90_000
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const row = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (row?.status === 'running') return
      if (row?.status === 'crashed' || row?.status === 'error' || row?.status === 'stopped' || row?.status === 'external/unmanaged') {
        throw new ServerProcessError('RESTART_START_FAILED', row.errorMessage ?? `The restarted process did not become ready (state: ${row.status}).`)
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(100, Math.max(1, deadline - Date.now()))))
    }
    const message = `Minecraft readiness was not confirmed within ${Math.ceil(timeoutMs / 1000)} seconds. The new process remains panel-owned; inspect its console before retrying.`
    await this.updateRuntime(serverId, { errorMessage: message })
    await this.addEntry(serverId, 'system', 'warn', 'Restart readiness wait timed out; the new process remains owned and was not force-killed.')
    throw new ServerProcessError('RESTART_READINESS_TIMEOUT', message)
  }

  async sendCommand(serverId: string, actorUserId: string, command: string, expectedSession?:string): Promise<void> {
    if(!gameInput.safeParse(command).success) throw new ServerProcessError('INVALID_GAME_COMMAND','A single Minecraft command is required.')
    if(expectedSession!==undefined && this.ownedSession(serverId)!==expectedSession) throw new ServerProcessError('STATE_CHANGED','The owned game process changed.')
    if (this.lifecycleOperations.has(serverId)) throw new ServerProcessError('SERVER_OPERATION_BUSY', 'Console commands are temporarily unavailable during a lifecycle operation.')
    const server = this.serverRow(serverId)
    this.requirePanelManaged(server)
    const managed = this.children.get(serverId)
    if (!managed || !managed.sessionId || managed.stopRequested || this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()?.status !== 'running') {
      throw new ServerProcessError('PROCESS_NOT_RUNNING', 'Console commands are available only while this server is ready and panel-owned.')
    }
    const at = this.now()
    const recent = (this.commandTimes.get(serverId) ?? []).filter((time) => at - time < 1000)
    if (recent.length >= 5) throw new ServerProcessError('COMMAND_RATE_LIMITED', 'Wait briefly before sending another console command.')
    recent.push(at)
    this.commandTimes.set(serverId, recent)
    const commandHash = createHash('sha256').update(command).digest('hex')
    await new Promise<void>((resolveWrite, rejectWrite) => {
      managed.child.stdin.write(`${command}\n`, (error) => error ? rejectWrite(error) : resolveWrite())
    }).catch(() => { throw new ServerProcessError('COMMAND_WRITE_FAILED', 'The console command could not be written to the owned process.') })
    try {
      await this.addEntry(serverId, 'command', 'info', `Command submitted (${command.length} characters; content not stored).`, new Date(this.now()).toISOString(), managed.sessionId)
      await this.event(serverId, actorUserId, 'server-command-submitted', 'success', JSON.stringify({ length: command.length, sha256: commandHash }))
    } catch {throw new ServerProcessError('STDIN_WRITTEN_AUDIT_UNAVAILABLE','Minecraft stdin accepted the command, but the audit record could not be completed. Do not retry.')}
  }

  async confirmStopped(serverId: string, actorUserId: string): Promise<ServerRuntime> {
    const server = this.serverRow(serverId)
    this.requirePanelManaged(server)
    const row = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    if (!row || row.status !== 'external/unmanaged') throw new ServerProcessError('PROCESS_NOT_UNMANAGED', 'This server does not need unmanaged-process recovery.')
    if (!row.processPid || !row.processBootId || !row.processStartMarker) throw new ServerProcessError('PROCESS_IDENTITY_UNKNOWN', 'The old process identity cannot be verified. Leave this server unmanaged to avoid a duplicate launch.')
    if (row.processBootId === this.bootId) {
      let marker: string | null
      try {
        marker = await readProcessStartMarker(row.processPid)
      } catch {
        throw new ServerProcessError('PROCESS_IDENTITY_UNAVAILABLE', 'The previous process identity could not be checked. Leave this server unmanaged and try again later.')
      }
      if (marker && marker === row.processStartMarker) throw new ServerProcessError('PROCESS_STILL_RUNNING', 'The previous panel process is still present. Stop it outside MMSManager, then retry this check.')
      if (marker === null) {
        // The original PID is absent, so the old process is no longer running.
      } else if (marker !== row.processStartMarker) {
        // The numeric PID now belongs to a different process; never signal it.
      }
    }
    await this.updateRuntime(serverId, {
      status: 'stopped', processPid: null, processStartMarker: null, processBootId: null, processPort: null,
      startedAt: null, lastExitCode: null, exitCodeUnavailable: true, errorMessage: null,
    })
    await this.addEntry(serverId, 'system', 'info', 'Administrator confirmed the previous process is no longer running; its identity check passed.')
    const exit:ProcessExitSummary={reason:'disappeared',signal:null,endedAt:new Date(this.now()).toISOString()}
    this.rememberExit(serverId,exit)
    await this.event(serverId,actorUserId,'server-unmanaged-process-cleared','success',JSON.stringify({exit,exitCode:null,pid:row.processPid,startTicks:row.processStartMarker,startedAt:row.startedAt,lastState:row.status,stopRequested:null,observedAfterRestart:true}))
    return this.get(serverId)
  }

  async shutdown(): Promise<void> {
    const ids = [...this.children.keys()]
    if (!ids.length) return
    await Promise.all(ids.map(async (serverId) => {
      const managed = this.children.get(serverId)
      if (!managed || managed.stopRequested) return
      managed.stopRequested = true
      managed.stopOperation={kind:'supervisor',action:'shutdown',id:null}
      await this.updateRuntime(serverId, { status: 'stopping', errorMessage: null })
      await this.addEntry(serverId, 'system', 'info', 'MMSManager is shutting down and requested a graceful server stop.')
      await this.event(serverId, null, 'server-stop-requested', 'success', 'A graceful stop was requested during local API shutdown.')
      managed.child.stdin.write('stop\n', (error) => {if(!error)managed.stopDelivered=true})
    }))
    const closeWait = Promise.all(ids.map((serverId) => this.children.get(serverId)?.closePromise ?? Promise.resolve()))
    const timeoutMs = this.waits.shutdownTimeoutMs ?? 15_000
    let timer: NodeJS.Timeout | undefined
    const waitResult = await Promise.race([
      closeWait.then(() => 'closed' as const),
      new Promise<'timeout'>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout('timeout'), timeoutMs)
        timer.unref()
      }),
    ])
    if (timer) clearTimeout(timer)
    if (waitResult === 'closed') return
    for (const serverId of ids) {
      const managed = this.children.get(serverId)
      if (!managed) continue
      managed.abandoned = true
      this.children.delete(serverId)
      const message = `The API shutdown wait reached ${Math.ceil(timeoutMs / 1000)} seconds. The server was not force-killed and will be treated as unmanaged until its stopped state is confirmed.`
      await this.updateRuntime(serverId, { status: 'external/unmanaged', errorMessage: message })
      finishServerSession(this.db, serverId, new Date(this.now()).toISOString(), 'interrupted')
      await this.event(serverId, null, 'server-process-externalized', 'failure', message)
      managed.child.stdin.destroy()
      managed.child.stdout.destroy()
      managed.child.stderr.destroy()
      managed.child.unref()
    }
  }

  private async recordSpawn(serverId: string, pid: number | null, managed:ManagedProcess): Promise<void> {
    if (!pid) return
    const marker = await readProcessStartMarker(pid).catch(() => null)
    if(marker)managed.cgroup=beginCgroup(pid,async()=>this.children.get(serverId)===managed && managed.child.exitCode===null && managed.child.signalCode===null && await readProcessStartMarker(pid)===marker)
    await this.updateRuntime(serverId, { processPid: pid, processStartMarker: marker, processBootId: this.bootId })
  }

  private beginConsoleSession(serverId: string, managed: ManagedProcess): void {
    if (managed.sessionId) return
    managed.sessionId = startServerSession(this.db, serverId, new Date(this.now()).toISOString(), managed.launchId)
    void this.addEntry(serverId, 'system', 'info', 'The panel-owned process session started.', new Date(this.now()).toISOString(), managed.sessionId)
    void this.addEntry(serverId, 'system', 'info', 'MMSManager is launching this panel-owned server process.', new Date(this.now()).toISOString(), managed.sessionId)
  }

  private onOutput(serverId: string, managed: ManagedProcess, stream: OutputStream, chunk: Buffer): void {
    if (managed.abandoned) return
    // Slow disks and slow viewers must not accumulate arbitrary Java stdout in RAM.
    // The retained SQLite display is independent of the private raw archive.
    if(this.rawPendingBytes+chunk.length<=2*1024*1024){
      this.rawPendingBytes+=chunk.length
      const queuedWrite=this.rawLogQueue.then(()=>this.appendRaw(serverId,managed,stream,chunk))
      this.rawLogQueue=queuedWrite.catch(()=>undefined).finally(()=>{this.rawPendingBytes-=chunk.length})
      managed.writeQueues[stream]=this.rawLogQueue
    }else if(!managed.rawBacklogNotified){
      managed.rawBacklogNotified=true
      void this.addEntry(serverId,'system','warn','Raw log writer fell behind; some raw bytes were omitted. Retained console entries remain available.',new Date(this.now()).toISOString(),managed.sessionId).catch(()=>{})
    }
    const decoder = stream === 'stdout' ? managed.stdoutDecoder : managed.stderrDecoder
    let text = decoder.write(chunk)
    const discard=stream==='stdout'?'stdoutDiscard':'stderrDiscard'
    if(managed[discard]){
      const end=text.indexOf('\n'); if(end<0)return
      text=text.slice(end+1);managed[discard]=false
    }
    const pendingKey = stream === 'stdout' ? 'stdoutPending' : 'stderrPending'
    let pending = managed[pendingKey] + text
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    this.receivedLines(serverId, managed, stream, lines.map((line) => line.replace(/\r$/, '')))
    if (pending.length > MAX_LINE_BYTES) {
      void this.addEntry(serverId,stream,severityFor(pending,stream),pending.slice(0,MAX_LINE_BYTES-21)+' [display truncated]',new Date(this.now()).toISOString(),managed.sessionId).catch(()=>{})
      managed[discard]=true
      pending = ''
    }
    managed[pendingKey] = pending
  }

  private receivedLines(serverId: string, managed: ManagedProcess, stream: OutputStream, lines: string[]): void {
    // One durable WAL commit and one ring trim per batch, not per line.
    // No deferred display backlog: batches remain within the current pipe read.
    const occurredAt = new Date(this.now()).toISOString()
    for (let offset = 0; offset < lines.length; offset += CONSOLE_TRANSACTION_LINES) {
      const batch = lines.slice(offset, offset + CONSOLE_TRANSACTION_LINES)
      let ids: number[] = []
      try {
        ids = this.writeConsoleEntries(serverId, batch.map((line) => {
          const message = line.length > MAX_LINE_BYTES ? line.slice(0, MAX_LINE_BYTES - 21) + ' [display truncated]' : line
          return { serverId, sessionId: managed.sessionId, occurredAt, source: stream, severity: severityFor(message, stream), message }
        }))
      } catch {
        // Keep processing trusted readiness/player responses even if the display
        // database is temporarily unwritable. Raw output has its own bounds.
      }
      for (const [index, line] of batch.entries()) {
        const consoleEntryId = ids[index]
        if (consoleEntryId !== undefined && stream === 'stdout' && this.children.get(serverId) === managed) {
          const parsed = parseOwnedServerLogLine(line.slice(0, MAX_LINE_BYTES))
          if (parsed) {
            try {
              recordStructuredServerEvent(this.db, {
                serverId, consoleEntryId, occurredAt, ...parsed, rawMessage: line.slice(0, MAX_LINE_BYTES), source: 'owned-log',
              }, this.now)
            } catch { /* Retained display rows and process signals are independent of derived statistics. */ }
          }
        }
        this.observeProcessLine(serverId, managed, stream, line)
      }
    }
  }

  private observeProcessLine(serverId: string, managed: ManagedProcess, stream: OutputStream, line: string): void {
    if (stream === 'stdout' && line.length<=MAX_LINE_BYTES && this.children.get(serverId) === managed) {
      const pending = this.playerQueries.get(serverId)
      const names = pending ? parsePlayerList(line) : null
      if (pending && names) {
        clearTimeout(pending.timer)
        this.playerQueries.delete(serverId)
        pending.resolve({ serverId, state: 'authoritative', source: 'owned-console-list', sampledAt: new Date(this.now()).toISOString(), names, reason: null })
      }
      const pendingAction = (this.playerActions.get(serverId) ?? []).find((action) => confirmsPlayerAction(action.action, action.username, line))
      if (pendingAction) this.finishPlayerAction(serverId, pendingAction, true)
    }
    if (stream === 'stdout' && !managed.stopRequested && /Done \([^)]*\)! For help/.test(line)) {
      void this.updateRuntime(serverId, { status: 'running', errorMessage: null, restartRequired: false })
        .then(() => this.addEntry(serverId, 'system', 'info', 'Minecraft readiness was confirmed from the server output.', new Date(this.now()).toISOString(), managed.sessionId))
        .then(() => this.event(serverId, null, 'server-ready', 'success', 'The panel-owned server reported Minecraft readiness.'))
        .then(() => this.get(serverId))
    }
  }

  private async appendRaw(serverId: string, managed: ManagedProcess, stream: OutputStream, bytes: Buffer): Promise<void> {
    const available = Math.max(0, MAX_TOTAL_RAW_LOG_BYTES - this.totalRawLogBytes)
    const acceptedLength = Math.min(bytes.byteLength, available)
    if (acceptedLength < bytes.byteLength && !managed.rawLogCapNotified) {
      managed.rawLogCapNotified = true
      await this.addEntry(serverId, 'system', 'warn', 'The 256 MiB raw log cap has been reached. Recent console lines remain available; no existing log files were removed.')
      await this.event(serverId, null, 'server-raw-log-cap-reached', 'success', 'Raw output logging paused at the global 256 MiB cap; retained console entries remain available.')
    }
    let offset = 0
    while (offset < acceptedLength) {
      let segment = managed.segments[stream]
      if (!segment || segment.size >= MAX_LOG_SEGMENT_BYTES) {
        await segment?.handle.sync()
        await segment?.handle.close()
        const index = segment ? segment.index + 1 : 0
        const path = join(this.logsDirectory, `${managed.launchId}-${stream}-${String(index).padStart(3, '0')}.log`)
        segment = { handle: await open(path, 'wx', 0o600), index, size: 0 }
        managed.segments[stream] = segment
      }
      const length = Math.min(acceptedLength - offset, MAX_LOG_SEGMENT_BYTES - segment.size)
      const part = bytes.subarray(offset, offset + length)
      await segment.handle.write(part, 0, part.length, segment.size)
      segment.size += part.length
      this.totalRawLogBytes += part.length
      offset += length
    }
  }

  private async finish(serverId: string, actorUserId: string | null, managed: ManagedProcess, code: number | null, signal:NodeJS.Signals|null): Promise<void> {
    const occurredAt=new Date(this.now()).toISOString()
    const before=this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId,serverId)).get()
    const crashReport=await fatalReport(managed.directory,managed.dirIdentity,managed.child.pid,Date.parse(managed.startedAt))
    const group=await endCgroup(await managed.cgroup)
    const exit:ProcessExitSummary={reason:cause(code,signal,managed.stopRequested&&managed.stopDelivered===true,crashReport),signal,endedAt:occurredAt}
    if (managed.sampleTimer) clearInterval(managed.sampleTimer)
    await managed.spawnRecorded.catch(()=>undefined)
    let rawLogComplete=true
    for (const stream of ['stdout', 'stderr'] as const) {
      const decoder = stream === 'stdout' ? managed.stdoutDecoder : managed.stderrDecoder
      const pendingKey = stream === 'stdout' ? 'stdoutPending' : 'stderrPending'
      try{
        const finalText=managed[pendingKey]+decoder.end()
        if(finalText)this.receivedLines(serverId,managed,stream,[finalText.replace(/\r$/,'')])
      }catch{rawLogComplete=false}
      try{await managed.writeQueues[stream];await managed.segments[stream]?.handle.sync()}
      catch{rawLogComplete=false}
      finally{try{await managed.segments[stream]?.handle.close()}catch{rawLogComplete=false}}
    }
    if(!rawLogComplete)console.warn('Owned process exited; its raw log could not be fully flushed.')
    if (this.children.get(serverId) === managed) this.children.delete(serverId)
    const playerQuery = this.playerQueries.get(serverId)
    if (playerQuery) {
      clearTimeout(playerQuery.timer)
      this.playerQueries.delete(serverId)
      playerQuery.resolve({ serverId, state: 'unavailable', source: 'unavailable', sampledAt: null, names: [], reason: 'The owned process exited before answering the list command.' })
    }
    for (const playerAction of [...(this.playerActions.get(serverId) ?? [])]) this.finishPlayerAction(serverId, playerAction, false)
    this.cpuSampler.clear(serverId)
    const status: 'stopped' | 'crashed' | 'error' = managed.spawnFailed ? 'error' : ['graceful-stop','clean-exit'].includes(exit.reason) ? 'stopped' : 'crashed'
    const explanation=exit.reason==='signal'?`The kernel reported process termination by ${signal}.`:exit.reason==='jvm-fatal-report'?'A matching JVM fatal error report was observed.':exit.reason==='nonzero-exit'?`The server process exited with code ${code}; the underlying cause is not confirmed.`:exit.reason==='graceful-stop'?'The owned process exited successfully after a graceful stop request.':exit.reason==='clean-exit'?'The owned process exited successfully without a panel stop request.':'The cause of process termination is unknown.'
    const detail=JSON.stringify({exit,exitCode:code,rawLogComplete,stopRequested:managed.stopRequested,stopDelivered:managed.stopDelivered??false,generation:managed.launchId,session:managed.sessionId,pid:managed.child.pid??null,startTicks:before?.processStartMarker??null,startedAt:managed.startedAt,lastState:before?.status??null,launchOperation:managed.launchOperation,stopOperation:managed.stopOperation??null,lastResources:managed.lastResources??null,cgroupMemoryEvents:group,jvmFatalReport:crashReport})
    await this.updateRuntime(serverId, {
      status, processPid: null, processStartMarker: null, processBootId: null, processPort: null,
      ...(managed.spawnFailed ? {} : { lastExitCode: code, exitCodeUnavailable: code === null }), errorMessage: managed.spawnFailed ? 'The selected Java process failed to start.' : status === 'crashed' ? explanation : null,
    })
    if(!managed.spawnFailed){
      this.rememberExit(serverId,exit)
      try{await this.event(serverId,actorUserId,status==='crashed'?'server-crashed':'server-stopped',status==='crashed'?'failure':'success',detail)}
      catch{console.error('Owned process exit status saved, but its detailed diagnostic event could not be persisted.')}
    }
    finishServerSession(this.db, serverId, occurredAt, status === 'crashed' ? 'crashed' : status === 'error' ? 'interrupted' : 'stopped')
    recordStructuredServerEvent(this.db, {
      serverId, occurredAt, category: 'server', eventType: status === 'crashed' ? 'server_crashed' : 'server_stopped',
      description: managed.spawnFailed?'The selected Java process failed to start.':explanation,
      confidence: 'high', source: 'panel-process',
    }, this.now)
    await this.addEntry(serverId, 'system', status === 'crashed' ? 'error' : 'info', managed.spawnFailed?'The selected Java process failed to start.':status==='stopped'?'The server process stopped.':explanation, occurredAt, managed.sessionId)
  }

  private async failStart(serverId: string, actorUserId: string | null, code: string, message: string): Promise<void> {
    const occurredAt = new Date(this.now()).toISOString()
    await this.updateRuntime(serverId, { status: 'error', processPid: null, processStartMarker: null, processBootId: null, processPort: null, errorMessage: message })
    recordStructuredServerEvent(this.db, { serverId, occurredAt, category: 'server', eventType: 'server_start_failed', description: 'The managed server process could not start.', confidence: 'high', source: 'panel-process' }, this.now)
    await this.addEntry(serverId, 'system', 'error', message)
    await this.event(serverId, actorUserId, code, 'failure', message)
  }

  private async writeRuntime(serverId: string, values: Omit<typeof localServerRuntime.$inferInsert, 'serverId'>): Promise<void> {
    this.db.insert(localServerRuntime).values({ ...values, serverId }).onConflictDoUpdate({
      target: localServerRuntime.serverId,
      set: { ...values, serverId },
    }).run()
  }

  private async updateRuntime(serverId: string, fields: Partial<typeof localServerRuntime.$inferInsert>): Promise<void> {
    const at = new Date(this.now()).toISOString()
    const existing = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    if (!existing) {
      await this.writeRuntime(serverId, {
        status: fields.status ?? 'stopped', processPid: fields.processPid ?? null,
        processStartMarker: fields.processStartMarker ?? null, processBootId: fields.processBootId ?? null,
        startedAt: fields.startedAt ?? null, updatedAt: at, lastExitCode: fields.lastExitCode ?? null,
        errorMessage: fields.errorMessage ?? null, restartRequired: fields.restartRequired ?? false,
      })
      return
    }
    this.db.update(localServerRuntime).set({ ...fields, updatedAt: at }).where(eq(localServerRuntime.serverId, serverId)).run()
  }

  private async addEntry(serverId: string, source: 'stdout' | 'stderr' | 'system' | 'command', severity: 'info' | 'warn' | 'error' | 'debug', message: string, occurredAt = new Date(this.now()).toISOString(), sessionId: string | null = null): Promise<number> {
    return this.writeConsoleEntries(serverId, [{ serverId, sessionId, occurredAt, source, severity, message: message.slice(0, MAX_LINE_BYTES) }])[0]!
  }

  private writeConsoleEntries(serverId: string, entries: ConsoleWrite[]): number[] {
    return this.db.transaction((tx) => {
      const ids = entries.map((entry) => Number(tx.insert(localServerConsoleEntries).values(entry).run().lastInsertRowid))
      const latest = tx.select({ id: localServerConsoleEntries.id }).from(localServerConsoleEntries)
        .where(eq(localServerConsoleEntries.serverId, serverId)).orderBy(desc(localServerConsoleEntries.id)).limit(1).offset(MAX_CONSOLE_ENTRIES - 1).get()
      if (latest) tx.delete(localServerConsoleEntries).where(and(eq(localServerConsoleEntries.serverId, serverId), lt(localServerConsoleEntries.id, latest.id))).run()
      return ids
    })
  }

  private async event(serverId: string | null, actorUserId: string | null, action: string, outcome: 'success' | 'failure', detail: string): Promise<void> {
    this.db.insert(localServerEvents).values({ serverId, actorUserId, action, outcome, occurredAt: new Date(this.now()).toISOString(), detail: detail.slice(0, 2048) }).run()
  }

  private finishPlayerAction(serverId: string, pending: PendingPlayerAction, confirmed: boolean): void {
    const actions = this.playerActions.get(serverId) ?? []
    const index = actions.indexOf(pending)
    if (index === -1) return
    actions.splice(index, 1)
    if (actions.length === 0) this.playerActions.delete(serverId)
    else this.playerActions.set(serverId, actions)
    clearTimeout(pending.timer)
    const confirmedAt = confirmed ? new Date(this.now()).toISOString() : null
    if (confirmed) void this.event(serverId, pending.actorUserId, `player-${pending.action}`, 'success', JSON.stringify({ username: pending.username }))
    pending.resolve({ state: confirmed ? 'confirmed' : 'unverified', action: pending.action, username: pending.username, submittedAt: pending.submittedAt, confirmedAt })
  }

  private serverRow(serverId: string) {
    const server = this.db.select().from(localServers).where(eq(localServers.id, serverId)).get()
    if (!server) throw new ServerProcessError('SERVER_NOT_FOUND', 'The registered server was not found.')
    return server
  }

  private requirePanelManaged(server: typeof localServers.$inferSelect): void {
    if (server.source !== 'created' || !server.managed) throw new ServerProcessError('SERVER_NOT_PANEL_MANAGED', 'Imported folders are read only. Only servers created by MMSManager can be controlled.')
  }
}
