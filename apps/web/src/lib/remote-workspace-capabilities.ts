import type { RemoteServer, RuntimeNode } from '../api/remote-servers'

/** Resolved against a particular node and its inventory. Transport capability is never an ACL.
 * The local provider endpoint cannot be used with a node's (non-global) server UUID.
 * filesOnline/worldsOnline come from the agent's negotiated protocol capability ports. */
export function remoteWorkspaceCapabilities(node: RuntimeNode | undefined, server: RemoteServer | undefined, inventoryFailed: boolean) {
  const online = node?.online === true && !inventoryFailed
  const managed = server?.managed === true
  const extensions = server?.software === 'paper' ? 'plugins'
    : ['forge', 'neoforge', 'fabric'].includes(server?.software ?? '') ? 'mods' : undefined
  function supports(id: string) {
    if (id === 'overview' || id === 'console') return true
    if (!managed) return false
    if(id==='runtime'||id==='software')return node?.configOnline===true||node?.configSupported===true
    if ((id==='logs'||id==='players') && node?.workspaceOnline) return true
    return ['properties', 'files', 'worlds', 'backups', 'automation'].includes(id) || id === extensions
  }
  return { online, managed, extensions, supports, files: online && managed && node?.filesOnline === true,
    data: online && managed && node?.worldsOnline === true }
}
