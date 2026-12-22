import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { DEFAULT_MONITORING_SETTINGS, type ServerRuntime, type ServerPlayerList } from '@mmsmanager/shared'
import { GameTelemetry } from './game-telemetry.js'
it('continues healthy games when siblings become unreadable and marks the last known inventory unavailable on a registry error', async () => {
  const a = randomUUID(),
    b = randomUUID(),
    rows = [a, b].map((id) => ({ id, name: id, managed: true }))
  let present = true
  const games = new GameTelemetry(
    async () => {
      if (!present) throw Error('offline')
      return rows
    },
    async (id) => {
      if (id === b) throw Error('removed concurrently')
      return {
        status: 'running',
        startedAt: '2026-01-01',
        uptimeSeconds: 3,
        cpuPercent: 12,
        memoryRssBytes: 500,
      } as ServerRuntime
    },
    async () => ({ state: 'unavailable' }) as ServerPlayerList,
    () => {},
  )
  const live = await games.read(DEFAULT_MONITORING_SETTINGS)
  expect(live[0]).toMatchObject({ state: 'running', cpuPercent: 12 })
  expect(live[1]).toMatchObject({ state: 'unavailable', cpuPercent: null, uptimeSeconds: null, playersOnline: null })
  present = false
  const missing = await games.read(DEFAULT_MONITORING_SETTINGS)
  expect(missing.map((v) => v.state)).toEqual(['unavailable', 'unavailable'])
})
it('limits and fairly schedules slow or unavailable owned player probes across a large registry', async () => {
  const rows = Array.from({ length: 12 }, () => ({ id: randomUUID(), name: 'Fixture', managed: true })),
    seen: string[] = []
  let now = Date.now()
  const games = new GameTelemetry(
    async () => rows,
    async () => ({ status: 'running', startedAt: '2026-01-01', uptimeSeconds: 3 }) as ServerRuntime,
    async (id) => {
      seen.push(id)
      return { state: 'unavailable' } as ServerPlayerList
    },
    () => {},
    () => now,
  )
  for (let i = 0; i < 3; i++) {
    await games.read(DEFAULT_MONITORING_SETTINGS)
    await Promise.resolve()
    now += 30000
    expect(seen).toHaveLength(4 * (i + 1))
  }
  expect(new Set(seen).size).toBe(12)
})

it('rejects late replies from former JVMs while all pending probe slots are occupied', async () => {
  const rows = Array.from({ length: 4 }, () => ({ id: randomUUID(), name: 'Fixture', managed: true }))
  const replies: ((value: ServerPlayerList) => void)[] = []
  const recorded: string[] = []
  const now = Date.parse('2026-12-18T12:00:00Z')
  let startedAt = '2026-12-18T11:00:00Z'
  const games = new GameTelemetry(
    async () => rows,
    async () => ({ status: 'running', startedAt, uptimeSeconds: 3 }) as ServerRuntime,
    () => new Promise((resolve) => replies.push(resolve)),
    (id) => recorded.push(id),
    () => now,
  )
  const reply = (serverId: string): ServerPlayerList => ({
    serverId,
    state: 'authoritative',
    source: 'owned-console-list',
    sampledAt: new Date(now).toISOString(),
    names: [],
    reason: null,
  })
  await games.read(DEFAULT_MONITORING_SETTINGS)
  expect(replies).toHaveLength(4)
  startedAt = '2026-12-18T11:55:00Z'
  const replacement = await games.read(DEFAULT_MONITORING_SETTINGS)
  expect(replies).toHaveLength(4) // Old requests still consume their pending slots.
  expect(replacement.every((row) => row.playersOnline === null)).toBe(true)
  replies.slice(0, 4).forEach((resolve, i) => resolve(reply(rows[i]!.id)))
  await Promise.resolve()
  expect(recorded).toEqual([])
  await games.read(DEFAULT_MONITORING_SETTINGS)
  expect(replies).toHaveLength(8)
  replies.slice(4).forEach((resolve, i) => resolve(reply(rows[i]!.id)))
  await Promise.resolve()
  expect(new Set(recorded)).toEqual(new Set(rows.map((row) => row.id)))
})
