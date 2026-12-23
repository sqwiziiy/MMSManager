import { createContext } from 'react'
import type { RuntimeNode } from '../api/remote-servers'

export type RuntimeNodesState = {
  nodes: RuntimeNode[]
  failed: boolean
  loading: boolean
  refresh: () => void
}

export const RuntimeNodesContext = createContext<RuntimeNodesState | null>(null)
