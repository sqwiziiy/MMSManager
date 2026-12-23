import { expect, it } from 'vitest'
import { telemetryPollMs } from './telemetry-poll'

it('uses the live producer interval independently of a local host collector', () => {
  expect(telemetryPollMs([{online:true,sample:{intervalMs:10_000}}],1000)).toBe(10_000)
  expect(telemetryPollMs([{online:true,sample:{intervalMs:30_000}},{online:true,sample:{intervalMs:5000}}],1000)).toBe(5000)
})
it('does not let offline or malformed samples force a busy loop', () => {
  expect(telemetryPollMs([{online:false,sample:{intervalMs:1000}},{online:true,sample:{intervalMs:0}}],1000)).toBe(2500)
  expect(telemetryPollMs([],100_000)).toBe(60_000)
})
