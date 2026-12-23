import { processExitSummary,type ProcessExitSummary } from '@mmsmanager/shared'
import { serverSoftwareSchema, type ServerInstallRequest, type ServerSoftware, type ServerPlayerAction } from '@mmsmanager/shared'
import { readRemotePermissions, type WorkspacePermissions } from './remote-access'
import { ApiRequestError, apiRequest } from './client'

const ROOT = '/api/v1/admin/nodes'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const identifier = (v: unknown): v is string => typeof v === 'string' && uuid.test(v)
const record = (v: unknown): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new TypeError('Expected object')
  return v as Record<string, unknown>
}
const str = (v: unknown, limit: number): string => {
  if (typeof v !== 'string' || v.length > limit) throw new TypeError('Invalid text')
  return v
}
const items = (value: unknown, max: number): unknown[] => {
  if (!Array.isArray(value) || value.length > max) throw new TypeError('Unexpected list')
  return value
}
const int = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new TypeError('Invalid integer')
  return v
}

export type RemoteState = 'starting' | 'running' | 'stopping' | 'stopped' | 'crashed' | 'error' | 'external/unmanaged' | 'unavailable'
export type RemoteServer = { lifecycleState?:'active'|'retained'|'deleting'|'deleted'|'ambiguous'; permissions?: WorkspacePermissions; accessRevision?: number; generation?:string; id: string; name: string; software: ServerSoftware; version: string | null; port: number | null; state: RemoteState; lastExit?:ProcessExitSummary; lastExitCode: number | null; managed: boolean }
export type RuntimeNode = { portPreflightOnline?:boolean; lifecycleOnline?: boolean; lifecycleSupported?: boolean; id: string; name: string; online: boolean; configOnline?:boolean; configSupported?:boolean; filesOnline?: boolean; worldsOnline?: boolean; workspaceSupported?:boolean; workspaceOnline?:boolean; servers: RemoteServer[]; retained?:RemoteServer[] }
export type RemoteCommandInput = { type: 'start' | 'stop' | 'restart'; serverId: string }
  | { type: 'minecraft'; serverId:string; generation:string; command:string }
  | { type: 'player'; serverId:string; generation:string; action:ServerPlayerAction; username?:string; confirmed:true }
  | { type: 'console'; serverId: string; command: string }
  | ({ type: 'create' } & Omit<ServerInstallRequest, 'javaPath'>)
  | { type: 'import'; folder: string; name: string; minMemoryMb: number; maxMemoryMb: number; acceptEula?: true; trustExecutable?: true }

const states = new Set<RemoteState>(['starting', 'running', 'stopping', 'stopped', 'crashed', 'error', 'external/unmanaged', 'unavailable'])
function lifecycleValue(value:unknown):NonNullable<RemoteServer['lifecycleState']>{
  return value==='retained'||value==='deleting'||value==='deleted'||value==='ambiguous'?value:'active'
}
const nodeList = {
  parse(value: unknown): RuntimeNode[] {
    return items(record(value)['nodes'], 128).map((v) => {
      const o = record(v)
      if (!identifier(o['id']) || typeof o['online'] !== 'boolean') throw new TypeError('Invalid node')
      const all = items(o['servers'], 128).map((s) => {
        const r = record(s)
        if (!identifier(r['id'])) throw new TypeError('Invalid server')
        const raw = typeof r['state'] === 'string' ? r['state'] as RemoteState : 'unavailable'
        return {
          lifecycleState:lifecycleValue(r['lifecycleState']),
          permissions:r['permissions'] && typeof r['permissions']==='object' ? readRemotePermissions(r['permissions']) : undefined, accessRevision:typeof r['accessRevision']==='number'?r['accessRevision']:undefined,
          generation:typeof r['generation']==='string'?str(r['generation'],128):undefined,id: r['id'], name: str(r['name'], 96), software: serverSoftwareSchema.catch('unknown').parse(r['software']),
          version: r['version'] == null ? null : str(r['version'], 80),
          port: r['port'] == null ? null : int(r['port']), state: states.has(raw) ? raw : 'unavailable',
          lastExit:processExitSummary.optional().parse(r['lastExit']),lastExitCode: r['lastExitCode'] == null ? null : int(r['lastExitCode']), managed: r['managed'] === true,
        }
      })
      return { id: o['id'], name: str(o['name'], 128), online: o['online'], portPreflightOnline:o['portPreflightOnline']===true, lifecycleOnline:o['lifecycleOnline']===true,lifecycleSupported:o['lifecycleSupported']===true,configOnline:o['configOnline']===true,configSupported:o['configSupported']===true,filesOnline: o['filesOnline'] === true, worldsOnline: o['worldsOnline'] === true, workspaceSupported:o['workspaceSupported']===true,workspaceOnline:o['workspaceOnline']===true,servers: all.filter(s=>s.lifecycleState==='active'),retained:all.filter(s=>s.lifecycleState!=='active')}
    })
  },
}
export type RemoteCommand = { id: string; status: string; error: string | null; serverId: string | null }
const commandResult = {
  parse(value: unknown): RemoteCommand {
    const envelope = record(value)
    const o = envelope['command'] === undefined ? envelope : record(envelope['command'])
    if (!identifier(o['id'])) throw new TypeError('Invalid command ID')
    return {
      id: o['id'], status: str(o['status'], 32),
      error: typeof o['error'] === 'string' ? str(o['error'], 600) : null,
      serverId: identifier(o['serverId']) ? o['serverId'] : null,
    }
  },
}
export type RemoteConsoleLine = { seq: number; text: string }
const consoleResult = {
  parse(value: unknown): { lines: RemoteConsoleLine[]; gap: boolean; online: boolean } {
    const o = record(value)
    return { gap: o['gap'] === true, online: o['online'] === true, lines: items(o['lines'], 500).map((v) => {
      const line = record(v)
      return { seq: int(line['seq']), text: str(line['text'], 8192) }
    }) }
  },
}

const segment = (id: string) => {
  if (!identifier(id)) throw new TypeError('Invalid identifier')
  return encodeURIComponent(id)
}
export const isRemoteIdentifier = identifier
export const getRuntimeNodes = (signal?: AbortSignal) => apiRequest(ROOT + '/runtime', nodeList, { signal })
export const getRemoteCommand = (nodeId: string, id: string, signal?: AbortSignal) =>
  apiRequest(ROOT + '/' + segment(nodeId) + '/commands/' + segment(id), commandResult, { signal })
export async function requestRemoteCommand(nodeId: string, input: RemoteCommandInput): Promise<RemoteCommand> {
  // UUIDv7: replace timestamp and version only; preserve 74 CSPRNG bits and RFC variant.
  const random=crypto.randomUUID(), time=Date.now().toString(16).padStart(12,'0')
  const id=input.type==='minecraft'||input.type==='player'
    ? time.slice(0,8)+'-'+time.slice(8)+'-7'+random.slice(15)
    : random
  try {
    const receipt = await apiRequest(ROOT + '/' + segment(nodeId) + '/commands', commandResult,
      { method: 'POST', headers: { 'Idempotency-Key': id }, body: JSON.stringify(input) })
    if (receipt.id !== id) return { id, status: 'unconfirmed', error: null, serverId: null }
    return receipt
  } catch (error) {
    // A disconnected browser cannot tell whether the panel persisted the command.
    // Poll this ID only; do not make a new POST or retry with a different ID.
    if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) throw error
    return { id, status: 'unconfirmed', error: null, serverId: null }
  }
}
export const getRemoteConsole = (nodeId: string, serverId: string, after: number, signal?: AbortSignal) =>
  apiRequest(ROOT + '/' + segment(nodeId) + '/servers/' + segment(serverId) + '/console?after=' + after, consoleResult, { signal })
