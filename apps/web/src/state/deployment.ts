import { createContext, useContext } from 'react'

import type { DeploymentMode } from '../api/deployment'
export type Deployment = {
  status: 'loading' | 'ready' | 'unavailable'
  mode: DeploymentMode | null
  localRuntime: boolean
  retry: () => void
}
export const DeploymentContext = createContext<Deployment>({
  status: 'loading', mode: null, localRuntime: false, retry: () => undefined,
})
export const useDeployment = () => useContext(DeploymentContext)
