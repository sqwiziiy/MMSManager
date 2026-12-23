import { z } from 'zod'
import { nodeInstallPort } from './file-link.js'
import { processExitSummary } from './process-exit.js'
import { batchSchema, telemetrySampleSchema, telemetrySettings } from './telemetry.js'
import { installSoftwareSchema, serverRuntimeStatusSchema, serverPlayerActionSchema } from './index.js'

const uuid = z.string().uuid()
const integer = z.number().int().safe().nonnegative()
const name = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .refine((v) => !/\p{C}/u.test(v))
const child = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,62}[A-Za-z0-9_-]$|^[A-Za-z0-9]$/)
const version = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_+.\-]{0,79}$/)
const memory = {
  minMemoryMb: z.number().int().min(512).max(131072),
  maxMemoryMb: z.number().int().min(512).max(131072),
}
export const minecraftCommand = z
  .string()
  .min(1)
  .max(192)
  .refine((v) => !/\p{C}/u.test(v) && /^(?:list|save-all(?: flush)?|say [\p{L}\p{M}\p{N} .,!?_'’-]{1,160})$/u.test(v))
// A single Minecraft input line, not a command language for the host. Preserve JSON, quotes and Unicode.
export const gameInput = z.string().min(1).max(2048).refine(v => !!v.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v.replace(/[\u200c\u200d]/g,'')))
const processGeneration = z.string().startsWith('running:').refine(v=>uuid.safeParse(v.slice(8)).success)
// A retired UUID cannot be admitted as new after finite receipt retention. The
// embedded issuance time is part of the idempotency key (not a replaceable header).
export function freshWorkspaceId(id:string,now:number) {
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id))return false
  const ms=Number.parseInt(id.slice(0,8)+id.slice(9,13),16)
  return ms>=now-60_000 && ms<=now+5000
}
export const remoteAction = z
  .discriminatedUnion('type', [
    z.object({ type: z.enum(['start', 'stop', 'restart']), serverId: uuid }).strict(),
    z.object({type: z.literal('minecraft'), serverId: uuid, generation:processGeneration, command: gameInput}).strict(),
    z.object({type:z.literal('player'), serverId:uuid, generation:processGeneration, action:serverPlayerActionSchema, username:z.string().regex(/^[A-Za-z0-9_]{3,16}$/).optional(), confirmed:z.literal(true)}).strict(),
    z.object({ type: z.literal('console'), serverId: uuid, command: minecraftCommand }).strict(),
    z
      .object({
        type: z.literal('import'),
        name,
        folder: child,
        ...memory,
        acceptEula: z.literal(true).optional(),
        trustExecutable: z.literal(true).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal('create'),
        name,
        directoryName: child,
        software: installSoftwareSchema,
        version,
        loaderVersion: version.optional(),
        installerVersion: version.optional(),
        paperBuild: integer.positive().optional(),
        ...memory,
        port: nodeInstallPort,
        eulaAccepted: z.literal(true),
        experimentalAcknowledged: z.boolean().optional(),
      })
      .strict(),
  ])
  .refine(v=>v.type!=='player' || (v.action==='whitelist-list' ? v.username===undefined : v.username!==undefined))
  .refine((v) => !('maxMemoryMb' in v) || v.maxMemoryMb >= v.minMemoryMb)
export const runtimeServer = z
  .object({
    id: uuid,
    name: z.string().min(1).max(96),
    software: z.string().max(32),
    version: z.string().max(80).nullable(),
    port: z.number().int().min(1).max(65535).nullable(),
    managed: z.boolean(),
    state: serverRuntimeStatusSchema,
    lastExitCode: z.number().int().nullable(),
    lastExit: processExitSummary.optional(),
    generation: z.string().max(128),
  })
  .strict()
export const runtimeInventory = z
  .array(runtimeServer)
  .max(128)
  .refine((xs) => new Set(xs.map((x) => x.id)).size === xs.length)
export const status = z.enum(['queued', 'received', 'succeeded', 'failed', 'expired', 'unknown'])
export const receipt = z
  .object({
    id: uuid,
    status,
    error: z
      .string()
      .regex(/^[A-Z0-9_:-]{1,96}$/)
      .nullable(),
    serverId: uuid.nullable(),
  })
  .strict()
export const delivery = z
  .object({
    id: uuid,
    nodeId: uuid,
    session: uuid,
    deadline: integer,
    generation: z.string().max(128).nullable(),
    action: remoteAction,
  })
  .strict()
export const lines = z.array(z.object({ seq: integer.positive(), text: z.string().max(512) }).strict()).max(24)
export const fromPanel = z.discriminatedUnion('type', [
  z.object({ type: z.literal('telemetrySettings'), settings: telemetrySettings }).strict(),
  z.object({ type: z.literal('telemetryAck'), id: uuid }).strict(),
  z.object({ type: z.literal('challenge'), nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
  z.object({ type: z.literal('ready'), session: uuid }).strict(),
  z.object({ type: z.literal('run'), delivery }).strict(),
  z.object({ type: z.literal('check'), ids: z.array(uuid).max(48) }).strict(),
  z.object({ type: z.literal('logs'), id: uuid, serverId: uuid, after: integer }).strict(),
])
export const fromAgent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('telemetryNow'), sample: telemetrySampleSchema }).strict(),
  z.object({ type: z.literal('telemetryHistory'), batch: batchSchema }).strict(),
  z.object({ type: z.literal('auth'), nodeId: uuid, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).strict(),
  z.object({ type: z.literal('inventory'), servers: runtimeInventory }).strict(),
  z.object({ type: z.literal('receipt'), receipt }).strict(),
  z.object({ type: z.enum(['logs', 'tail']), id: uuid, serverId: uuid, lines }).strict(),
])
export type RemoteAction = z.infer<typeof remoteAction>
export type Delivery = z.infer<typeof delivery>
export type Receipt = z.infer<typeof receipt>
export type RuntimeServer = z.infer<typeof runtimeServer>
export type Lines = z.infer<typeof lines>
export const proof = (nodeId: string, nonce: string) => ['MMSManager.Agent.Runtime.WSS.1', nodeId, nonce].join('\n')
