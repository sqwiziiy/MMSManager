import { z } from 'zod'
import { serverRuntimeStatusSchema } from './index.js'

const uuid = z.string().uuid()
const int = z.number().int().safe().nonnegative()
const metric = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
const nullable = metric.nullable()
const percent = z.number().min(0).max(100).nullable()
const label = z
  .string()
  .max(120)
  .refine((v) => !/\p{C}/u.test(v))
export const telemetrySettings = z
  .object({
    fastSampleMs: int.min(1000).max(60000),
    historySaveMs: int.min(5000).max(60000),
    diskRefreshMs: int.min(10000).max(60000),
    statusPollMs: int.min(5000).max(30000),
  })
  .strict()
export type TelemetrySettings = z.infer<typeof telemetrySettings>
export const telemetryServerSchema = z
  .object({
    id: uuid,
    name: label,
    state: serverRuntimeStatusSchema,
    cpuPercent: percent,
    memoryRssBytes: nullable,
    playersOnline: int.max(1_000_000).nullable(),
    playersSampledAt: int.nullable().optional(),
    uptimeSeconds: nullable,
    lastExitCode: z.number().int().nullable(),
    tps: z.null(),
    mspt: z.null(),
  })
  .strict()
export const telemetrySampleSchema = z
  .object({
    at: int,
    intervalMs: int.min(1000).max(60000),
    host: z
      .object({
        cpuPercent: percent,
        cpuModel: label.nullable(),
        coreCount: int.positive().nullable(),
        memoryUsedBytes: nullable,
        memoryTotalBytes: nullable,
        swapUsedBytes: nullable,
        swapTotalBytes: nullable,
        rxBytesPerSecond: nullable,
        txBytesPerSecond: nullable,
        uptimeSeconds: nullable,
        loadAverage: z.tuple([metric, metric, metric]).nullable(),
        temperatures: z.array(z.object({ name: label, celsius: z.number().min(-100).max(250) }).strict()).max(32),
        disks: z
          .array(
            z
              .object({ id: label, name: label, totalBytes: nullable, usedBytes: nullable, availableBytes: nullable })
              .strict(),
          )
          .max(128),
      })
      .strict(),
    servers: z
      .array(telemetryServerSchema)
      .max(128)
      .refine((xs) => new Set(xs.map((x) => x.id)).size === xs.length),
  })
  .strict()
export type TelemetrySample = z.infer<typeof telemetrySampleSchema>
export const telemetryOverviewSchema = z.object({
  nodes: z
    .array(
      z.object({
        id: uuid,
        name: z.string(),
        online: z.boolean(),
        lastSampleAt: int.nullable(),
        sample: telemetrySampleSchema.nullable(),
      }),
    )
    .max(128),
})
export type TelemetryOverview = z.infer<typeof telemetryOverviewSchema>

const kind = z.enum(['server_started', 'server_stopped', 'server_crashed', 'server_session_interrupted'])
export const eventSchema = z
  .object({ id: z.string().regex(/^[0-9a-f-]{36}:[se]$/), serverId: uuid, at: int, type: kind })
  .strict()
const series = z.tuple([int.max(120), metric.max(1e19), nullable]) // independently counted non-null values, sum, peak
export const minuteSchema = z
  .object({
    at: int.refine((x) => x % 60000 === 0),
    scope: z.union([uuid, z.literal('host')]),
    samples: int.max(120),
    rev: int.positive(),
    cpu: series,
    ram: series,
    players: series,
    observedRunningMs: int.max(60000),
    diskPeakBytes: nullable.optional(),
    rxBytes: nullable.optional(),
    txBytes: nullable.optional(),
  })
  .strict()
  .refine(
    (m) =>
      m.cpu[0] <= m.samples &&
      m.ram[0] <= m.samples &&
      [m.cpu, m.ram, m.players].every(([n, sum, peak]) =>
        n === 0
          ? sum === 0 && peak === null
          : peak !== null && sum >= peak && sum <= n * peak + Math.max(1, n * peak) * 1e-10,
      ) &&
      (m.cpu[2] ?? 0) <= 100 &&
      (m.players[2] ?? 0) <= 1_000_000,
  )
export type Minute = z.infer<typeof minuteSchema>
export type MetricEvent = z.infer<typeof eventSchema>
export const batchSchema = z
  .object({ id: uuid, minutes: z.array(minuteSchema).max(80), events: z.array(eventSchema).max(32) })
  .strict()
export type TelemetryBatch = z.infer<typeof batchSchema>
const summary = z.object({
  samples: int,
  cpuAvg: nullable,
  cpuPeak: nullable,
  ramAvg: nullable,
  ramPeak: nullable,
  playersAvg: nullable,
  playersPeak: nullable,
  observedRunningMs: int,
})
export const telemetryHistorySchema = z.object({
  date: z.string(),
  timeZone: z.string(),
  from: int,
  to: int,
  summary,
  points: z.array(summary.extend({ at: int })),
  events: z.array(z.object({ at: int, serverId: uuid, type: kind })),
  outages: z.array(
    z.object({ from: int, to: int.nullable(), reason: z.enum(['transport', 'sampling', 'panel_restart']).optional() }),
  ),
})
export type TelemetryHistory = z.infer<typeof telemetryHistorySchema>
export const telemetryCalendarSchema = z.object({ days: z.array(z.object({ date: z.string(), samples: int })) })
export type TelemetryCalendar = z.infer<typeof telemetryCalendarSchema>
