import { getAgentReleaseStatus } from './releases.js'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { nodeIdSchema, nodeNameSchema } from '@mmsmanager/shared/agent'
import type { ServerProviderRegistry } from '../providers/provider.js'
import { NodeError, type NodeStore } from './store.js'

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>
export function registerNodes(
  app: FastifyInstance,
  nodes: NodeStore,
  providers: ServerProviderRegistry,
  origin: string,
  admin: Guard,
  mutate: Guard,
) {
  const id = (v: unknown) => {
    const res = nodeIdSchema.safeParse((v as { nodeId?: unknown } | null)?.nodeId)
    if (!res.success) throw new NodeError(400, 'AGENT_INVALID_REQUEST')
    return res.data
  }
  app.get('/api/v1/admin/nodes', { preHandler: admin }, async () => ({
    nodes: await Promise.all(nodes.ids().map((id) => providers.call('agent:' + id, 'nodeOverview', 'get'))),
  }))
  app.get('/api/v1/admin/nodes/agent-release', { preHandler: admin }, async (_req, reply) => {
    reply.header('cache-control', 'private, no-store')
    return getAgentReleaseStatus(origin)
  })
  app.post('/api/v1/admin/nodes', { preHandler: mutate }, async (req, reply) => {
    if (!origin.startsWith('https://')) throw new NodeError(409, 'AGENT_HTTPS_REQUIRED')
    const name = nodeNameSchema.safeParse(req.body)
    if (!name.success) throw new NodeError(400, 'AGENT_INVALID_REQUEST')
    return reply.code(201).send(nodes.issue(req.principal!.userId, name.data))
  })
  app.post('/api/v1/admin/nodes/:nodeId/rotate', { preHandler: mutate }, async (req) => {
    if (!origin.startsWith('https://')) throw new NodeError(409, 'AGENT_HTTPS_REQUIRED')
    return nodes.issue(req.principal!.userId, { id: id(req.params) })
  })
  app.post('/api/v1/admin/nodes/:nodeId/revoke', { preHandler: mutate }, async (req) => {
    nodes.revoke(id(req.params), req.principal!.userId)
    return { ok: true }
  })
  app.delete('/api/v1/admin/nodes/:nodeId', { preHandler: mutate }, async (req) => {
    nodes.removeRevoked(id(req.params), req.principal!.userId)
    return { ok: true }
  })
  // The API is hard-bound to loopback; the configured HTTPS reverse proxy is the network TLS boundary.
  // Never trust forwarded headers or cookie/session credentials on this separate agent surface.
  const agentGuard: Guard = async (req) => {
    if (
      !origin.startsWith('https://') ||
      req.headers.cookie ||
      req.headers['sec-fetch-site'] ||
      req.headers.authorization
    )
      throw new NodeError(403, 'AGENT_TRANSPORT_REJECTED')
  }
  app.post('/api/v1/agent/enroll', { preHandler: agentGuard }, async (req) => nodes.enroll(req.body))
  app.post('/api/v1/agent/challenge', { preHandler: agentGuard }, async (req) => nodes.challenge(id(req.body)))
  app.post(
    '/api/v1/agent/heartbeat',
    { preHandler: agentGuard, bodyLimit: 128 * 1024, config: { rateLimit: { max: 2_000, timeWindow: '1 minute' } } },
    async (req) => nodes.heartbeat(req.body),
  )
}
