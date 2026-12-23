import { apiRequest } from './client'

export type DeploymentMode = 'controller' | 'legacy-local'
export type DeploymentCapabilities = { mode: DeploymentMode; localRuntime: boolean }

/** Missing, unknown and internally inconsistent modes cannot enable local runtime. */
export function parseDeployment(value: unknown): DeploymentCapabilities {
  if (!value || typeof value !== 'object' || !('mode' in value) || !('localRuntime' in value)) {
    throw new TypeError('Missing deployment settings')
  }
  if (value.mode === 'controller' && value.localRuntime === false) return {mode: 'controller', localRuntime: false}
  if (value.mode === 'legacy-local' && value.localRuntime === true) return {mode: 'legacy-local', localRuntime: true}
  throw new TypeError('Invalid deployment mode')
}

export const getDeployment = (signal: AbortSignal) =>
  apiRequest('/api/v1/deployment', {parse: parseDeployment}, {signal})
