import { OPERATION_CATALOG, nodeRuntimeSettings, type JvmOptions, type OperationId } from '@mmsmanager/shared'
import { apiRequest } from './client'
import { remoteServerPrefix } from './remote-access'

const ids = new Set<string>(OPERATION_CATALOG.map(row => row.id))
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected record')
  return value as Record<string, unknown>
}
function operations(value: unknown): OperationId[] {
  if (!Array.isArray(value) || value.length > ids.size + 128 || value.some(id => typeof id !== 'string')) throw new TypeError('Invalid permissions')
  return [...new Set(value.filter((id): id is OperationId => ids.has(id)))]
}

export type DelegationAccount = {
  userId: string
  username: string
  displayName: string
  role: 'member' | 'administrator'
  enabled: boolean
  permissions: OperationId[]
  trusted: boolean
}
export type DelegationPolicy = { revision: number; supported: OperationId[]; users: DelegationAccount[] }
export type DelegationSelf = { administrator: boolean; supported: OperationId[]; permissions: OperationId[]; trusted: boolean }
function account(value: unknown): DelegationAccount {
  const { userId, username, displayName, role, enabled, permissions, trusted } = object(value)
  if (typeof userId !== 'string' || typeof username !== 'string' || typeof displayName !== 'string'
      || (role !== 'member' && role !== 'administrator') || typeof enabled !== 'boolean'
      || typeof trusted !== 'boolean') throw new TypeError('Invalid account')
  return { userId, username, displayName, role, enabled, permissions: operations(permissions), trusted }
}
const policy = { parse(value: unknown): DelegationPolicy {
  const { revision, supported, users } = object(value)
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(users) || users.length > 500) throw new TypeError('Invalid revision')
  return { revision, supported: operations(supported), users: users.map(account) }
} }
const self = { parse(value: unknown): DelegationSelf {
  const { administrator, permissions, trusted, supported } = object(value)
  if (typeof administrator !== 'boolean' || typeof trusted !== 'boolean') throw new TypeError('Invalid current access')
  return { administrator, trusted, permissions: operations(permissions), supported: operations(supported) }
} }
function path(server: string, node?: string): string {
  return (node ? remoteServerPrefix(node, server) : '/api/v1/admin/servers/' + encodeURIComponent(server)) + '/delegation'
}
export function readDelegation(server: string, node?: string, signal?: AbortSignal) {
  return apiRequest(path(server, node), policy, { signal })
}
export function readSelfDelegation(server: string, node?: string, signal?: AbortSignal) {
  return apiRequest(path(server, node) + '/self', self, { signal })
}
export function saveDelegation(server: string, node: string | undefined, change: Pick<DelegationAccount, 'userId' | 'permissions' | 'trusted'> & { revision: number; confirmRisk?: boolean }, signal?: AbortSignal) {
  return apiRequest(path(server, node), policy, { method: 'PUT', body: JSON.stringify(change), signal })
}

export type DelegatedLaunchPatch = {
  java?: { mode: 'auto' } | { mode: 'manual'; id: string }
  memory?: { min: number; max: number }
  jvm?: JvmOptions
}
export function readDelegatedLaunch(server: string, signal?: AbortSignal) {
  return apiRequest(path(server) + '/launch', nodeRuntimeSettings, { signal })
}
export function saveDelegatedLaunch(server: string, change: DelegatedLaunchPatch) {
  return apiRequest(path(server) + '/launch', nodeRuntimeSettings, { method: 'PATCH', body: JSON.stringify(change) })
}
