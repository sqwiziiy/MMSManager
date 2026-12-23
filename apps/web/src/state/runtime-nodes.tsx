import type { ReactNode } from 'react'
import { useRuntimeNodePolling } from '../lib/use-remote-servers'
import { RuntimeNodesContext } from './runtime-nodes-context'

/** One permission-scoped inventory poll for the authenticated workspace. */
export function RuntimeNodesProvider({ children }: { children: ReactNode }) {
  const inventory = useRuntimeNodePolling(true)
  return <RuntimeNodesContext.Provider value={inventory}>{children}</RuntimeNodesContext.Provider>
}
