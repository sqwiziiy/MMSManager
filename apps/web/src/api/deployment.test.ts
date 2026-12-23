import { expect, it } from 'vitest'
import { parseDeployment } from './deployment'

it('accepts truthful controller and explicitly enabled legacy deployments', () => {
  for (const [mode,localRuntime] of [['legacy-local',true],['controller',false]] as const) {
    expect(parseDeployment({mode,localRuntime})).toEqual({mode,localRuntime})
  }
})
it('never enables local execution from a missing, newer or contradictory response', () => {
  for (const response of [null, {}, {mode:'unknown',localRuntime:true}, {mode:'controller',localRuntime:true},
    {mode:'legacy-local',localRuntime:false}, {mode:'legacy-local',localRuntime:'true'}]) {
    expect(()=>parseDeployment(response)).toThrow()
  }
})
