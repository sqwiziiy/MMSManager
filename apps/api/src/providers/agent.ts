import type { FileMethod } from '@mmsmanager/shared/file-link'
import { NodeError } from '../nodes/store.js'
import type { ServerProvider } from './provider.js'
import type { NodeStore } from '../nodes/store.js'
import { nodeIdSchema } from '@mmsmanager/shared/agent'

/** Reserved namespace for node-level observations. Never returns paths or falls back to local services. */
export function agentBinding(id: string, nodes: NodeStore) {
  return id.startsWith('agent:') && nodeIdSchema.safeParse(id.slice(6)).success && nodes.has(id.slice(6))
    ? 'agent'
    : undefined
}
export const createAgentProvider = (nodes: NodeStore): ServerProvider => ({
  id: 'agent',
  operations: { nodeOverview: { get: (id: string) => nodes.describe(id.slice(6)) } },
})


/** Runtime inventory IDs are only unique *on their node*. This port never feeds a node
 * server ID into the central/local provider registry, even for an offline binding. */
export function agentFilePort(
  online: (node: string) => boolean,
  owns: (node: string, server: string) => boolean,
  send: (node: string, server: string, actor: string, method: FileMethod, input: unknown) => Promise<unknown>,
) {
  return {
    online,
    async call(node: string, server: string, actor: string, method: FileMethod, input: unknown) {
      if (!online(node)) throw new NodeError(503, 'REMOTE_FILES_OFFLINE')
      if (!owns(node, server)) throw new NodeError(404, 'REMOTE_SERVER_NOT_FOUND')
      return send(node, server, actor, method, input)
    },
  }
}
