import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { getDeployment } from '../api/deployment'
import { DeploymentContext, type Deployment } from './deployment'
import { observationDeadline } from '../lib/observation-deadline'

export function DeploymentProvider({ children }: { children: ReactNode }) {
  const [revision, setRevision] = useState(0)
  const retry = useCallback(() => setRevision((value) => value + 1), [])
  const [state, setState] = useState<Omit<Deployment, 'retry'>>({status: 'loading', mode: null, localRuntime: false})
  useEffect(() => {
    const controller = new AbortController()
    void getDeployment(observationDeadline(controller.signal)).then(value => {
      if (!controller.signal.aborted) setState({status:'ready', ...value})
    }).catch(() => { if (!controller.signal.aborted) setState({status:'unavailable', mode:null, localRuntime:false}) })
    return () => controller.abort()
  }, [revision])
  return <DeploymentContext.Provider value={{ ...state, retry }}>{children}</DeploymentContext.Provider>
}
