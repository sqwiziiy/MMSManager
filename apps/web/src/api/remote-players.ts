import { serverPlayerListResultSchema } from '@mmsmanager/shared'
import { workspaceLists, type z } from '@mmsmanager/shared/file-link'
import { apiRequest } from './client'
import { isRemoteIdentifier } from './remote-servers'

function workspace(node: string, server: string) {
  if (!isRemoteIdentifier(node) || !isRemoteIdentifier(server)) throw new TypeError('Invalid node or server ID')
  return '/api/v1/admin/nodes/' + encodeURIComponent(node) + '/servers/' + encodeURIComponent(server) + '/workspace'
}

export type RemotePlayerLists = z.infer<typeof workspaceLists>

export async function readRemotePlayers(node: string, server: string, signal?: AbortSignal) {
  const result = await apiRequest(workspace(node, server) + '/players', serverPlayerListResultSchema, { signal })
  if (result.players.serverId !== server) throw new TypeError('The response did not match this server.')
  return result.players
}

export const readRemotePlayerLists = (node: string, server: string, signal?: AbortSignal) =>
  apiRequest(workspace(node, server) + '/lists', workspaceLists, { signal })
