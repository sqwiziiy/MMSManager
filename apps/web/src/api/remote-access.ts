import type { ServerAccessGrantUser, ServerAccessPermissions } from '@mmsmanager/shared'
import { apiRequest } from './client'

export const baseAccessKeys = [
  'viewServer','viewLogs','sendConsoleCommands','controlLifecycle','startServer','stopServer','restartServer','viewPlayers','moderatePlayers',
  'viewMods','manageMods','viewFiles','manageFiles','viewSettings','manageSettings','viewWorlds','viewBackups','createBackups',
] as const satisfies readonly (keyof ServerAccessPermissions)[]
export const remoteExtraAccessKeys = ['viewStatistics','viewAutomation','manageAutomation','manageWorlds','downloadBackups'] as const
export type RemotePermission = keyof ServerAccessPermissions | typeof remoteExtraAccessKeys[number]
export type WorkspacePermissions = ServerAccessPermissions & Partial<Record<typeof remoteExtraAccessKeys[number], boolean>>
export type WorkspaceAccessUser = Omit<ServerAccessGrantUser, 'permissions'> & { permissions: WorkspacePermissions }
export type RemoteAccess = { users: WorkspaceAccessUser[]; revision: number }
export const remoteServerPrefix = (node: string, server: string) => '/api/v1/admin/nodes/'+encodeURIComponent(node)+'/servers/'+encodeURIComponent(server)

function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new TypeError('Expected object')
  return v as Record<string, unknown>
}
export function readRemotePermissions(v: unknown): WorkspacePermissions {
  const values = object(v)
  return Object.fromEntries([...baseAccessKeys,...remoteExtraAccessKeys].map(k=>[k,values[k]===true])) as WorkspacePermissions
}
const accessResult = {
  parse(value: unknown): RemoteAccess {
    const row = object(value)
    if (!Array.isArray(row['users']) || row['users'].length>500 || typeof row['revision']!=='number' || !Number.isSafeInteger(row['revision']) || row['revision']<0) throw new TypeError('Invalid remote policy')
    return {revision:row['revision'],users:row['users'].map(v=>{
      const u=object(v)
      const {userId,username,displayName,role,enabled,permissions}=u
      if (typeof userId!=='string'||typeof username!=='string'||typeof displayName!=='string'||typeof enabled!=='boolean'||(role!=='administrator'&&role!=='member')) throw new TypeError('Invalid remote account')
      return { userId,username,displayName,role,enabled,permissions:readRemotePermissions(permissions) }
    })}
  },
}
export const getRemoteAccess = (node:string,server:string,signal?:AbortSignal) =>
  apiRequest(remoteServerPrefix(node,server)+'/access',accessResult,{signal})
export const putRemoteAccess = (node:string,server:string,userId:string,permissions:WorkspacePermissions,revision:number) =>
  apiRequest(remoteServerPrefix(node,server)+'/access',accessResult,{method:'PUT',body:JSON.stringify({userId,permissions,revision})})
