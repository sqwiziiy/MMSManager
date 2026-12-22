import { z } from 'zod'

// The agent sends observations only. Do not add a generic command or file operation here.
export const AGENT_PROTOCOL = 1
export const HEARTBEAT_MS = 5_000
export const OFFLINE_MS = 20_000
export const CLOCK_WINDOW_MS = 90_000
export const MAX_AGENT_SERVERS = 128
export const nodeIdSchema = z.string().uuid()
const label = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((s) => !Array.from(s).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
export const nodeNameSchema = z.object({ name: label(64) }).strict()
export const agentTicketSchema = z
  .object({ nodeId: nodeIdSchema, token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.string().datetime() })
  .strict()
export const agentServerSchema = z
  .object({ id: nodeIdSchema, name: label(96), software: label(32), version: label(64).nullable() })
  .strict()
export const agentHostSchema = z
  .object({ hostname: label(255), os: label(128), arch: label(24), agentVersion: label(32), agentReleaseRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() })
  .strict()
export const agentSnapshotSchema = z
  .object({
    host: agentHostSchema,
    inventoryState: z.enum(['ready', 'unconfigured', 'unavailable']),
    servers: z.array(agentServerSchema).max(MAX_AGENT_SERVERS),
  })
  .strict()
  .refine(
    (v) =>
      (v.inventoryState === 'ready' || !v.servers.length) &&
      new Set(v.servers.map((s) => s.id)).size === v.servers.length,
  )
export const nodeSummarySchema = z
  .object({
    id: nodeIdSchema,
    name: label(64),
    status: z.enum(['online', 'offline', 'connecting', 'incompatible']),
    revoked: z.boolean(),
    lastSeenAt: z.string().datetime().nullable(),
    host: agentHostSchema.nullable(),
    inventoryState: z.enum(['ready', 'unconfigured', 'unavailable']),
    servers: z.array(agentServerSchema).max(MAX_AGENT_SERVERS),
  })
  .strict()
export const nodeListSchema = z.object({ nodes: z.array(nodeSummarySchema).max(128) }).strict()
export type AgentSnapshot = z.infer<typeof agentSnapshotSchema>
export type AgentTicket = z.infer<typeof agentTicketSchema>
export type AgentNode = z.infer<typeof nodeSummarySchema>
export const agentChallengeSchema = z.object({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict()
export const agentEnvelopeSchema = z
  .object({
    nodeId: nodeIdSchema,
    nonce: agentChallengeSchema.shape.nonce,
    protocol: z.number().int().min(1).max(65535),
    at: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    payload: z
      .string()
      .min(1)
      .max(122880)
      .regex(/^[A-Za-z0-9_-]+$/),
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
  .strict()
export const agentEnrollSchema = z
  .object({
    nodeId: nodeIdSchema,
    token: agentTicketSchema.shape.token,
    publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/),
  })
  .strict()
export function heartbeatMessage(v: Omit<z.infer<typeof agentEnvelopeSchema>, 'signature'>): string {
  return ['MMSManager.Agent.Heartbeat.1', v.nodeId, String(v.protocol), String(v.at), v.nonce, v.payload].join('\n')
}

export const AGENT_RUNTIME_SCHEMA = 40
const releaseArtifactSchema = z.object({
  file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.tar\.gz$/),
  bytes: z.number().int().positive().max(256 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
const releaseTargetSchema = z.object({ transport: releaseArtifactSchema, runtime: releaseArtifactSchema }).strict()
export const agentReleaseManifestSchema = z.object({
  format: z.literal(1),
  product: z.literal('mmsmanager-agent'),
  version: z.string().min(1).max(32).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  revision: z.number().int().positive().max(2147483647),
  protocol: z.number().int().min(1).max(65535),
  schema: z.number().int().positive().max(100_000),
  nodeMajor: z.number().int().positive().max(1000),
  targets: z.object({ x86_64: releaseTargetSchema.optional(), aarch64: releaseTargetSchema.optional() }).strict(),
}).strict().refine((m) => Boolean(m.targets.x86_64 || m.targets.aarch64))

export const agentReleaseStatusSchema = z.object({
  panel: z.string().url().max(512).nullable(),
  state: z.enum(['unconfigured', 'invalid', 'verified']),
  release: z.object({
    version: z.string().max(64),
    revision: z.number().int().positive().max(2147483647),
    targets: z.array(z.enum(['x86_64', 'aarch64'])).min(1).max(2),
    compatible: z.boolean(),
  }).strict().nullable(),
}).strict().refine((info) => (info.state === 'verified') === (info.release !== null))
export type AgentReleaseStatus = z.infer<typeof agentReleaseStatusSchema>
