import { delegatedLaunchPatch } from '../auth/delegated-launch.js'
import type { OperationId } from '@mmsmanager/shared'
import { explicitState,retainedPermit } from '../auth/delegation.js'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AppDatabase } from '../db/client.js'
import type { RemoteAccess } from './access.js'
import { eq,sql } from 'drizzle-orm'
import { setTimeout as delay } from 'node:timers/promises'
import { auditEvents, users } from '../db/schema.js'
import { z, type FileMethod } from '@mmsmanager/shared/file-link'
import {
  nodeRuntimeSettings,nodeSoftwareInfo,nodeTaskList,serverWorldsResultSchema,
  worldTrashListSchema,
  serverBackupsResultSchema,
  serverBackupPreviewResultSchema,
  backupPolicySchema,
  backupPolicyPreviewSchema,
  serverAutomationResultSchema,
} from '@mmsmanager/shared'
import { NodeError } from './store.js'
import { writeKind, readKind } from './data-supervisor.js'

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>
type Dispatch = (n: string, s: string, a: string, m: FileMethod, i: unknown) => Promise<unknown>
const receipt = z
  .object({
    id: z.uuid(),
    kind: writeKind,
    state: z.enum(['running', 'succeeded', 'failed', 'uncertain']),
    processedBytes: z.number().int().nonnegative(),
    updatedAt: z.iso.datetime(),
    error: z
      .string()
      .regex(/^[A-Z_0-9]{1,80}$/)
      .nullable(),
    result: z.unknown().nullable(),
  })
  .strict()
const single = z.object({ operation: receipt }).strict(),
  many = z.object({ operations: z.array(receipt).max(50) }).strict()
const reads = [
  ['/lifecycle','lifecycle',z.object({name:z.string(),managed:z.boolean(),state:z.enum(['active','retained','deleted','ambiguous']),canDelete:z.boolean(),records:z.array(z.object({id:z.uuid(),bytes:z.number(),eligible:z.boolean()})).max(16)})],
  ['/worlds', 'worlds', serverWorldsResultSchema],
  ['/worlds/trash', 'trash', worldTrashListSchema],
  ['/backups', 'backups', serverBackupsResultSchema],
  ['/backups/:id/preview', 'preview', serverBackupPreviewResultSchema],
  ['/backup-policy', 'policy', backupPolicySchema],
  ['/backup-policy/preview', 'policyPreview', backupPolicyPreviewSchema],
  ['/runtime-settings','runtimeSettings',nodeRuntimeSettings],
  ['/software/detection','softwareInfo',nodeSoftwareInfo],
  ['/scheduled-tasks','scheduledTasks',nodeTaskList],
  ['/automation', 'automation', serverAutomationResultSchema],
] as const
const writes = [
  ['POST','/lifecycle/rename','serverRename'],['POST','/lifecycle/unregister','serverUnregister'],['POST','/lifecycle/restore','serverRestore'],['POST','/lifecycle/prepare','serverPrepare'],['POST','/lifecycle/delete','serverDelete'],['POST','/lifecycle/cleanup','recoveryClean'],
  ['POST', '/worlds/trash', 'worldTrash'],
  ['POST', '/worlds/trash/:id/restore', 'worldRestore'],
  ['POST', '/worlds/trash/:id/purge', 'worldPurge'],
  ['POST', '/worlds/trash/:id/recover', 'worldRecover'],
  ['POST', '/worlds/active', 'worldActive'],
  ['POST', '/backups', 'backupCreate'],
  ['POST', '/backups/:id/restore', 'backupRestore'],
  ['POST', '/backups/:id/delete', 'backupDelete'],
  ['PUT', '/backup-policy', 'policyUpdate'],
  ['PUT','/runtime-settings','runtimeUpdate'],['PATCH','/runtime-settings','runtimeUpdate'],
  ['POST','/software/replace','softwareReplace'],
  ['PUT','/automation/restart','restartUpdate'],
  ['POST','/automation/jobs/:id/acknowledge','jobAck'],
  ['POST','/scheduled-tasks','taskCreate'],
  ['PUT','/scheduled-tasks/:id','taskEdit'],
  ['DELETE','/scheduled-tasks/:id','taskDelete'],
  ['PUT', '/automation', 'automationUpdate'],
] as const
const params = z.object({ nodeId: z.uuid(), serverId: z.uuid(), id: z.uuid().optional() }).strict()
export function registerDataRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  prefix: string,
  admin: Guard,
  mutate: Guard,
  call: Dispatch,
  ready: (node: string) => boolean,
  configReady:(node:string)=>boolean=()=>false,
  scoped?:{auth:Guard;write:Guard;access:RemoteAccess},
  lifecycleReady:(node:string)=>boolean=()=>false,
  delegatedLaunchReady:(node:string)=>boolean=()=>false,
) {
  const caps:Partial<Record<string,OperationId>>={worlds:'worlds.view',trash:'worlds.view',worldTrash:'worlds.trash',worldRestore:'worlds.restore',worldActive:'worlds.manage',worldPurge:'worlds.purge',backups:'backups.view',preview:'backups.download',backupCreate:'backups.create',backupRestore:'backups.restore',backupDelete:'backups.delete',automation:'schedule.view',scheduledTasks:'schedule.view',serverRename:'server.rename',serverUnregister:'registration.unregister',serverPrepare:'server.delete',serverDelete:'server.delete',softwareInfo:'software.view',runtimeSettings:'software.view',softwareReplace:'software.update'}
  const ensure=(req:FastifyRequest,n:string,s:string,kind:string)=>{
    if(!scoped)return
    if(kind==='runtimeUpdate'){
      if(req.method==='PATCH'){
        if(!delegatedLaunchReady(n))throw new NodeError(409,'PROVIDER_UNSUPPORTED')
        const d=delegatedLaunchPatch.safeParse(req.body);if(!d.success)throw new NodeError(400,'INVALID_LAUNCH_PATCH')
        scoped.access.requireOperation(req,n,s,'software.view')
        if(d.data.java)scoped.access.requireOperation(req,n,s,'java.select')
        if(d.data.memory)scoped.access.requireOperation(req,n,s,'ram.edit')
        if(d.data.jvm)scoped.access.requireOperation(req,n,s,'jvm.edit')
        return
      }
      if(req.method==='GET')return scoped.access.requireOperation(req,n,s,'software.view')
    }
    if((kind==='serverRestore'||kind==='lifecycle')&&retainedPermit(db,n,s,req.principal!.userId)&&scoped.access.account(req).role==='member')return
    if(kind==='worldRecover'&&!explicitState(db,n,s,req.principal!.userId))return scoped.access.require(req,n,s,'manageWorlds')
    if(kind==='lifecycle'){
      if(scoped.access.account(req).role==='administrator')return
      if(scoped.access.operations(req,n,s).some(v=>v==='registration.unregister'||v==='server.delete'||v==='server.rename'))return
    }
    scoped.access.requireOperation(req,n,s,caps[kind]??'admin')
  }
  function owned(req:FastifyRequest,n:string,s:string,id:string,k:string){return !!db.get(sql`SELECT 1 FROM remote_data_owners WHERE user=${req.principal!.userId} AND node=${n} AND server=${s} AND operation=${id} AND kind=${k}`)}
  const check = (req: FastifyRequest, reply: FastifyReply) => {
    const p = params.safeParse(req.params)
    if (!p.success) throw new NodeError(400, 'INVALID_ID')
    if(!retainedPermit(db,p.data.nodeId,p.data.serverId,req.principal!.userId))scoped?.access.require(req,p.data.nodeId,p.data.serverId,'viewServer');else scoped?.access.account(req)
    if (!ready(p.data.nodeId)) throw new NodeError(503, 'REMOTE_DATA_OFFLINE')
    reply.header('cache-control', 'private, no-store')
    return p.data
  }
  for (const [suffix, kind, schema] of reads)
    app.get(prefix + suffix, { preHandler: scoped?.auth??admin }, async (req, res) => {
      const p = check(req, res),
        actor = req.principal!.userId
      ensure(req,p.nodeId,p.serverId,kind)
      if(kind==='lifecycle'&&!lifecycleReady(p.nodeId))throw new NodeError(503,'LIFECYCLE_UNAVAILABLE')
      if(['runtimeSettings','softwareInfo','scheduledTasks'].includes(kind)&&!configReady(p.nodeId))throw new NodeError(503,'CONFIG_UNAVAILABLE')
      if (kind === 'preview') {
        const { ticket } = z
          .object({ ticket: z.uuid() })
          .strict()
          .parse(await call(p.nodeId, p.serverId, actor, 'previewBegin', { id: p.id }))
        const until = Date.now() + 6 * 3600_000
        while (!res.raw.destroyed && Date.now() < until) {
          const account = db
            .select({ enabled: users.enabled, role: users.role })
            .from(users)
            .where(eq(users.id, actor))
            .get()
          if(scoped)ensure(req,p.nodeId,p.serverId,kind);else if (!account?.enabled || account.role !== 'administrator')
            throw new NodeError(403, 'ACCESS_REVOKED')
          const r = z
            .discriminatedUnion('ready', [
              z.object({ ready: z.literal(false) }).strict(),
              z.object({ ready: z.literal(true), value: schema }).strict(),
            ])
            .parse(await call(p.nodeId, p.serverId, actor, 'previewReady', { id: ticket }))
          if (r.ready){ensure(req,p.nodeId,p.serverId,kind);return r.value}
          await delay(350)
        }
        throw new NodeError(503, 'BACKUP_VERIFICATION_TIMEOUT')
      }
      const value=schema.parse(
        await call(p.nodeId, p.serverId, actor, 'dataRead', {
          kind: readKind.parse(kind),
          ...(p.id ? { id: p.id } : {}),
        }),
      )
      ensure(req,p.nodeId,p.serverId,kind)
      if(kind==='backups'&&req.principal!.role!=='administrator'){
        const v=serverBackupsResultSchema.parse(value)
        return {...v,storageUsedBytes:v.items.reduce((a,b)=>a+b.archiveSizeBytes,0),storageLimitBytes:null,storageAvailableBytes:null,quotaWarning:false}
      }
      if(kind==='lifecycle'&&req.principal!.role!=='administrator')return {...value,records:[]}
      return value
    })
  app.post(prefix+'/software/:id/cancel',{preHandler:mutate,bodyLimit:1024},async(req,res)=>{
    const p=check(req,res)
    if(!configReady(p.nodeId))throw new NodeError(503,'CONFIG_UNAVAILABLE')
    const value=z.object({cancelled:z.literal(true)}).strict().parse(await call(p.nodeId,p.serverId,req.principal!.userId,'configCancel',{id:p.id}))
    db.insert(auditEvents).values({actorUserId:req.principal!.userId,action:'node.software.cancel:'+p.nodeId+':'+p.serverId+':'+p.id,outcome:'success',occurredAt:new Date().toISOString()}).run()
    return value
  })
  // The ticket carries no mutation and is scoped to this node/server/actor.
  // Never synthesize a replacement ticket on the write path after a lost response.
  app.post(prefix + '/data-operations/ticket', { preHandler: scoped?.write??mutate, bodyLimit: 1024 }, async (req, res) => {
    const p = check(req, res)
    const credential=z.object({ id: z.uuid(), ticket: z.string().min(1).max(128) }).strict().parse(
      await call(p.nodeId, p.serverId, req.principal!.userId, 'dataReserve', {}),
    )
    if(req.principal!.role==='administrator'||retainedPermit(db,p.nodeId,p.serverId,req.principal!.userId)||scoped?.access.operations(req,p.nodeId,p.serverId).some(v=>v==='registration.unregister'||v==='server.delete'))scoped?.access.issue(p.nodeId,p.serverId,req.principal!.userId,credential.id,credential.ticket)
    return credential
  })
  for (const [method, suffix, kind] of writes)
    app.route({
      method,
      url: prefix + suffix,
      preHandler: scoped?.write??mutate,
      bodyLimit: 65536,
      handler: async (req, res) => {
        const p = check(req, res),
          actor = req.principal!.userId,
          key = z.uuid().safeParse(req.headers['idempotency-key'])
        ensure(req,p.nodeId,p.serverId,kind)
        if((kind.startsWith('server')||kind==='recoveryClean')&&!lifecycleReady(p.nodeId))throw new NodeError(503,'LIFECYCLE_UNAVAILABLE')
        if(['runtimeUpdate','softwareReplace','restartUpdate','jobAck','taskCreate','taskEdit','taskDelete'].includes(kind)&&!configReady(p.nodeId))throw new NodeError(503,'CONFIG_UNAVAILABLE')
        if (!key.success) throw new NodeError(400, 'IDEMPOTENCY_KEY_REQUIRED')
        const rawTicket = req.headers['x-mms-data-ticket']
        if (rawTicket !== undefined && (typeof rawTicket !== 'string' || rawTicket.length > 128))
          throw new NodeError(400, 'DATA_TICKET_REQUIRED')
        // Audit admission, not completion. Node journal records the result independently of delivery.
        db.insert(auditEvents)
          .values({
            actorUserId: actor,
            action: `node.data.request.${kind}:${p.nodeId}:${p.serverId}:${key.data}`,
            outcome: 'success',
            occurredAt: new Date().toISOString(),
          })
          .run()
        // Revoke before sending the command. No ACK never implies no side effect.
        if(kind==='serverUnregister'||kind==='serverDelete'||kind==='serverRestore')scoped?.access.admit(p.nodeId,p.serverId,actor,key.data,rawTicket,kind)
        const result = single.parse(
          await call(p.nodeId, p.serverId, actor, 'dataSubmit', {
            kind,
            key: key.data,
            ...(rawTicket ? { ticket: rawTicket } : {}),
            ...(p.id ? { object: p.id } : {}),
            body: kind==='runtimeUpdate'&&method==='PATCH'?{delegated:delegatedLaunchPatch.parse(req.body)}:req.body ?? {},
          }),
        )
        if(result.operation.id!==key.data||result.operation.kind!==kind)throw new NodeError(502,'INVALID_NODE_RECEIPT')
        scoped?.access.observe(p.nodeId,p.serverId,key.data,kind,result.operation.state)
        if(req.principal!.role!=='administrator')db.transaction(tx=>{
          tx.run(sql`INSERT OR IGNORE INTO remote_data_owners VALUES(${p.nodeId},${p.serverId},${key.data},${actor},${kind},${Date.now()})`)
          tx.run(sql`DELETE FROM remote_data_owners WHERE rowid IN (SELECT rowid FROM remote_data_owners WHERE node=${p.nodeId} ORDER BY admitted DESC,rowid DESC LIMIT -1 OFFSET 4096)`)
        })
        if(req.principal!.role!=='administrator'&&(kind==='serverUnregister'||kind==='serverDelete'||kind==='serverRestore'))return res.code(202).send({...result,operation:{...result.operation,result:null}})
        ensure(req,p.nodeId,p.serverId,kind);return res.code(202).send(result)
      },
    })
  app.get(prefix + '/data-operations/:id', { preHandler: scoped?.auth??admin }, async (req, res) => {
    const p = check(req, res)
    const r=single.parse(await call(p.nodeId, p.serverId, req.principal!.userId, 'dataGet', { id: p.id }))
    if(r.operation.id!==p.id)throw new NodeError(502,'INVALID_NODE_RECEIPT')
    if(req.principal!.role!=='administrator'&&!owned(req,p.nodeId,p.serverId,r.operation.id,r.operation.kind))throw new NodeError(404,'DATA_OPERATION_NOT_FOUND')
    ensure(req,p.nodeId,p.serverId,r.operation.kind)
    scoped?.access.observe(p.nodeId,p.serverId,r.operation.id,r.operation.kind,r.operation.state)
    return r
  })
  app.get(prefix + '/data-operations', { preHandler: scoped?.auth??admin }, async (req, res) => {
    const p = check(req, res)
    const r=many.parse(await call(p.nodeId, p.serverId, req.principal!.userId, 'dataList', {}))
    if(req.principal!.role!=='administrator'){
      const rights=scoped!.access.operations(req,p.nodeId,p.serverId)
      r.operations=r.operations.filter(op=>!!caps[op.kind]&&rights.includes(caps[op.kind]!)&&owned(req,p.nodeId,p.serverId,op.id,op.kind))
    }
    return r
  })
}
