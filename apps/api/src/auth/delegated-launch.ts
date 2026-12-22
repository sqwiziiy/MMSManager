import { createHmac, randomBytes } from 'node:crypto'
import { totalmem } from 'node:os'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  jvmOptionsSchema, nodeJavaId, nodeRuntimeSettings, serverRuntimeSettingsUpdateSchema,
  type OperationId, type ServerRuntimeSettings,
} from '@mmsmanager/shared'
import { z } from '@mmsmanager/shared/file-link'
import type { AppDatabase } from '../db/client.js'
import { NodeError } from '../nodes/store.js'
import type { ServerProviderRegistry } from '../providers/provider.js'
import type { JavaRuntime, JavaRuntimeRegistry } from '../servers/java.js'
import { userOperations, verifySession } from './delegation.js'

export const delegatedRamLimit = (hostMemory = totalmem()) => Math.min(131072, Math.floor(hostMemory / 1024 ** 2))
const patch = z.object({
  java: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('auto') }).strict(),
    z.object({ mode: z.literal('manual'), id: nodeJavaId }).strict(),
  ]).optional(),
  memory: z.object({ min: z.number().int().min(512).max(131072), max: z.number().int().min(512).max(131072) }).strict()
    .refine(value => value.max >= value.min).optional(),
  jvm: jvmOptionsSchema.optional(),
}).strict().refine(value => Boolean(value.java || value.memory || value.jvm))
export const delegatedLaunchPatch = patch
type Gate = (req: FastifyRequest, reply: FastifyReply) => Promise<void>

export function registerDelegatedLaunch(app: FastifyInstance, db: AppDatabase, providers: ServerProviderRegistry,
  java: JavaRuntimeRegistry, auth: Gate, write: Gate, now: () => number = Date.now) {
  const opaqueKey = randomBytes(32)
  const token = (path: string) => 'j1-'+createHmac('sha256', opaqueKey).update(path).digest('hex')
  const mask = (cfg: ServerRuntimeSettings, inventory: readonly JavaRuntime[]) => nodeRuntimeSettings.parse({
    settings: { ...cfg, javaPath: cfg.javaPath ? token(cfg.javaPath) : null, javaCompatibilityOverrideConfirmed: false },
    runtimes: inventory.slice(0,128).map(item => ({ ...item, path: token(item.path) })), active: null,
  })
  const scope = (req: FastifyRequest) => z.object({ serverId: z.uuid() }).strict().parse(req.params).serverId
  function requirePermission(req: FastifyRequest, server: string, ids: OperationId[]) {
    if (verifySession(db, req, now()) === 'administrator') return
    const grants = userOperations(db,'local',server,req.principal!.userId).permissions
    if (!grants.includes('server.view')) throw new NodeError(404,'SERVER_NOT_FOUND')
    if (ids.some(id=>!grants.includes(id))) throw new NodeError(403,'SERVER_PERMISSION_REQUIRED')
  }
  const path = '/api/v1/admin/servers/:serverId/delegation/launch'
  app.get(path, { preHandler: auth }, async (req,reply) => {
    const server = scope(req)
    requirePermission(req,server,['software.view'])
    const inventory = await java.scan()
    const result = await providers.call(server, 'runtimeSettings','get',inventory)
    requirePermission(req,server,['software.view'])
    reply.header('Cache-Control','private, no-store')
    return mask(result, inventory)
  })
  app.patch(path,{ preHandler:write,bodyLimit:8192 },async(req,reply)=>{
    const server=scope(req),parsed=patch.safeParse(req.body)
    if(!parsed.success)throw new NodeError(400,'INVALID_LAUNCH_PATCH')
    const input=parsed.data
    const permissions:OperationId[]=['software.view']
    if(input.java)permissions.push('java.select')
    if(input.memory)permissions.push('ram.edit')
    if(input.jvm)permissions.push('jvm.edit')
    requirePermission(req,server,permissions)
    if(input.memory && input.memory.max>delegatedRamLimit())throw new NodeError(400,'RAM_EXCEEDS_HOST_LIMIT')
    const inventory=await java.scan()
    const selector=input.java?.mode==='manual'?input.java.id:null
    const selected=selector?inventory.find(row=>token(row.path)===selector):null
    if(input.java?.mode==='manual'&&!selected)throw new NodeError(409,'NO_COMPATIBLE_JAVA')
    const result=await providers.call(server,'runtimeSettings','update',req.principal!.userId,current=>{
      requirePermission(req,server,permissions)
      return serverRuntimeSettingsUpdateSchema.parse({
        ...current,
        ...(input.java?{javaSelectionMode:input.java.mode,javaPath:selected?.path??null}:{}),
        ...(input.memory?{minMemoryMb:input.memory.min,maxMemoryMb:input.memory.max}:{}),
        ...(input.jvm?{jvmOptions:input.jvm}:{}),
      })
    },inventory)
    requirePermission(req,server,['software.view'])
    reply.header('Cache-Control','private, no-store')
    return mask(result,inventory)
  })
}
