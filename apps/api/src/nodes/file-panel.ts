import {fileInventoryProfile,projectFileList} from './file-inventory-profile.js'
import type { OperationId } from '@mmsmanager/shared'
import type { RemoteAccess } from './access.js'
import {normalizeRulePath} from '../auth/file-access.js'
import {registerDataRoutes} from './data-panel.js'
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { Readable } from 'node:stream'
import {setTimeout as delay} from 'node:timers/promises'
import { WebSocketServer, WebSocket } from 'ws'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { eq,sql } from 'drizzle-orm'
import { portPreflightInput, portPreflightResult, z,memberTextPath,transferStart } from '@mmsmanager/shared/file-link'
import { CHUNK_BYTES, FILE_FRAME, workspaceLists, workspaceLogQuery, fileProof, transferDigest, type FileMethod } from '@mmsmanager/shared/file-link'
import {
  serverConsoleResponseSchema,serverConsoleSessionsResponseSchema,serverPlayerListResultSchema,
  serverFileListSchema,serverFilePathQuerySchema,
  serverFileReadSchema,
  serverFileTrashSchema,
  serverJarUploadPreviewSchema,
  serverJarUploadResultSchema,
  serverModsInventoryResultSchema,
  serverPropertiesResultSchema,
} from '@mmsmanager/shared'
import { agentFilePort } from '../providers/agent.js'
import { NodeError } from './store.js'
import { auditEvents, users, sessions } from '../db/schema.js'
import type { AppDatabase } from '../db/client.js'
type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>
type Session = { id: string; key: string }
const cursor = z
  .object({ id: z.uuid(), offset: z.number().int().nonnegative(), chunkSize: z.literal(CHUNK_BYTES) })
  .strict()
const snapshot = z
  .object({
    id: z.uuid(),
    size: z
      .number()
      .int()
      .min(0)
      .max(1024 ** 3),
    sha256: transferDigest,
  })
  .strict()
const pulled = z
  .object({
    offset: z.number().int().nonnegative(),
    data: z.string().max(4 * Math.ceil(CHUNK_BYTES / 3)),
    sha256: transferDigest,
  })
  .strict()
const uuid = (s: unknown) => {
  if (!z.uuid().safeParse(s).success) throw new NodeError(400, 'INVALID_ID')
  return s as string
}
const publicStatus = (c: string) =>
  c === 'TRANSFER_NO_SPACE' || c === 'ENOSPC'
    ? 507
    : c.includes('NOT_FOUND')
      ? 404
      : c.includes('BUSY') || c === 'TRANSFER_QUOTA'
        ? 429
        : c === 'FILE_SESSION_EXPIRED' || c === 'FILE_OPERATION_UNCONFIRMED'
          ? 503
          : c.includes('PROTECT') || c === 'JAR_NOT_TRUSTED_ON_NODE'
            ? 403
            : c.includes('TOO_LARGE')
              ? 413
              : 409
export function registerFileChannel(
  app: FastifyInstance,
  db: AppDatabase,
  origin: string,
  admin: Guard,
  mutate: Guard,
  session: (node: string) => Session | undefined,
  managed: (node: string, server: string) => boolean,
  scoped?:{auth:Guard;write:Guard;access:RemoteAccess},
  owns=managed,
) {
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: FILE_FRAME })
  const channels = new Map<string, { socket: WebSocket; session: string; portPreflight:boolean; inventoryV2:boolean; rootHints:boolean; worlds:boolean; delegatedLaunch:boolean; lifecycle:boolean; config:boolean; workspace:boolean }>(),
    nonces = new Map<string, number>()
  const pending = new Map<string, { ws: WebSocket; done: (v: unknown) => void; fail: (e: Error) => void }>()
  function connected(node: string) {
    const s = session(node),
      ch = channels.get(node)
    return s && ch && ch.session === s.id && ch.socket.readyState === WebSocket.OPEN ? { s, ws: ch.socket } : undefined
  }
  app.server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/api/v1/agent/files') return
    try {
      if (
        !origin.startsWith('https://') ||
        req.headers.cookie ||
        req.headers.authorization ||
        req.headers.origin ||
        req.headers['sec-fetch-site'] ||
        sockets.clients.size >= 144
      )
        throw Error()
      const node = uuid(req.headers['x-mms-node']),
        sid = uuid(req.headers['x-mms-runtime']),
        s = session(node)
      const nonce = req.headers['x-mms-file-nonce'],
        signature = req.headers['x-mms-file-proof']
      if (
        !s ||
        s.id !== sid ||
        typeof nonce !== 'string' ||
        !/^\d{13}:[\da-f-]{36}$/.test(nonce) ||
        typeof signature !== 'string' ||
        !/^[\w-]{86}$/.test(signature) ||
        Math.abs(Date.now() - Number(nonce.slice(0, 13))) > 15000 ||
        nonces.has(nonce) ||
        nonces.size >= 2048
      )
        throw Error()
      if (
        !verify(
          null,
          Buffer.from(fileProof(node, sid, nonce)),
          createPublicKey({ key: Buffer.from(s.key, 'base64url'), format: 'der', type: 'spki' }),
          Buffer.from(signature, 'base64url'),
        )
      )
        throw Error()
      nonces.set(nonce, Date.now())
      sockets.handleUpgrade(req, socket, head, (ws) => {
        channels.get(node)?.socket.terminate()
        channels.set(node, { socket: ws, session: sid, portPreflight:req.headers['x-mms-port-preflight']==='1', inventoryV2:req.headers['x-mms-file-inventory']==='2', rootHints:req.headers['x-mms-file-root-hints']==='1', delegatedLaunch:req.headers['x-mms-delegated-launch']==='1', lifecycle:req.headers['x-mms-lifecycle']==='1', config:req.headers['x-mms-configuration']==='1', worlds:req.headers['x-mms-worlds']==='1',workspace:req.headers['x-mms-workspace']==='1' })
        ws.on('error', () => ws.terminate())
        ws.on('message', (buf, binary) => {
          try {
            if (binary || connected(node)?.ws !== ws) throw Error()
            const m = JSON.parse(buf.toString()) as { id: unknown; ok: unknown; value?: unknown; code?: unknown }
            const p = pending.get(uuid(m.id))
            if (!p) return
            if (p.ws !== ws) throw Error()
            if (m.ok === true) p.done(m.value)
            else if (m.ok === false && typeof m.code === 'string' && /^[A-Z_0-9]{1,80}$/.test(m.code))
              p.fail(new NodeError(publicStatus(m.code), m.code))
            else throw Error()
          } catch {
            ws.terminate()
          }
        })
        ws.on('close', () => {
          if (channels.get(node)?.socket === ws) channels.delete(node)
          for (const p of pending.values()) if (p.ws === ws) p.fail(new NodeError(503, 'FILE_OPERATION_UNCONFIRMED'))
        })
      })
    } catch {
      socket.destroy()
    }
  })
  const timer = setInterval(() => {
    for (const [n, v] of nonces) if (Date.now() - v > 16000) nonces.delete(n)
    for (const [n, c] of channels) if (!connected(n)) c.socket.terminate()
  }, 1000)
  timer.unref()
  app.addHook('preClose', async () => {
    clearInterval(timer)
    for (const ws of sockets.clients) ws.terminate()
    await new Promise<void>((ok) => sockets.close(() => ok()))
  })
  function dispatch(node: string, server: string, actor: string, method: FileMethod, input: unknown): Promise<unknown> {
    const c = connected(node)
    if (!c) throw new NodeError(503, 'REMOTE_FILES_OFFLINE')
    if (
      pending.size >= 64 ||
      [...pending.values()].filter((p) => p.ws === c.ws).length >= 5 ||
      c.ws.bufferedAmount > FILE_FRAME
    )
      throw new NodeError(429, 'TRANSFER_BUSY')
    const timeoutMs = method === 'portPreflight' ? 6000 : 100000
    const id = randomUUID(),
      scope = createHash('sha256')
        .update(c.s.key + '\0' + actor)
        .digest('hex')
    const msg = JSON.stringify({
      id,
      node,
      server,
      session: c.s.id,
      actor: scope,
      method,
      input,
      deadline: Date.now() + timeoutMs,
    })
    if (Buffer.byteLength(msg) > FILE_FRAME) throw new NodeError(413, 'FILE_FRAME_LIMIT')
    return new Promise((ok, fail) => {
      const t = setTimeout(() => p.fail(new NodeError(503, 'FILE_OPERATION_UNCONFIRMED')), timeoutMs)
      const p = {
        ws: c.ws,
        done: (v: unknown) => {
          clearTimeout(t)
          pending.delete(id)
          ok(v)
        },
        fail: (e: Error) => {
          clearTimeout(t)
          pending.delete(id)
          fail(e)
        },
      }
      pending.set(id, p)
      c.ws.send(msg, (e) => {
        if (e) p.fail(new NodeError(503, 'FILE_OPERATION_UNCONFIRMED'))
      })
    })
  }
  const port = agentFilePort((node) => !!connected(node), managed, dispatch)
  const lifecyclePort=agentFilePort((node)=>!!connected(node),owns,dispatch)
  const call:typeof port.call=(node,server,actor,method,input)=>{
    const kind=(input as {kind?:string}|null)?.kind
    const registration=method==='dataGet'||method==='dataList'||method==='dataReserve'||method==='dataRead'&&kind==='lifecycle'||method==='dataSubmit'&&!!kind&&['serverRestore','serverUnregister','serverRename'].includes(kind)
    return (method==='dataGet'?agentFilePort((n)=>!!connected(n),()=>true,dispatch):registration?lifecyclePort:port).call(node,server,actor,method,input)
  }
  const prefix = '/api/v1/admin/nodes/:nodeId/servers/:serverId'
  const authorize=(req:FastifyRequest,node:string,server:string,cap:OperationId|'admin')=>scoped?.access.requireOperation(req,node,server,cap)
  const sharedPath=(raw:unknown,root=false)=>{
    if(typeof raw!=='string')throw new NodeError(403,'FILE_PATH_NOT_GRANTED')
    const normalized=normalizeRulePath(raw)
    if(raw!==normalized||!(root&&normalized===''||normalized==='member-shared'||normalized.startsWith('member-shared/')))throw new NodeError(403,'FILE_PATH_NOT_GRANTED')
  }
  const operationCaps:Partial<Record<FileMethod,OperationId>>={list:'files.view',read:'files.view',write:'files.edit',create:'files.create',rename:'files.rename',move:'files.rename',delete:'files.delete',mods:'extensions.view',enable:'extensions.enable',disable:'extensions.disable',quarantine:'extensions.delete',restoreMod:'extensions.enable',propertiesGet:'properties.view',propertiesSet:'properties.edit'}
  const isShared=(p:unknown)=>typeof p==='string'&&(p==='member-shared'||p.startsWith('member-shared/'))
  function ordinaryMutation(p:unknown,extended:boolean){
    if(typeof p!=='string'||!p||normalizeRulePath(p)!==p||(!extended&&(!p.startsWith('member-shared/')||p==='member-shared'))||!p.split('/').every(v=>/^[a-z0-9][a-z0-9 _-]{0,80}(?:\.txt)?$/i.test(v)))throw new NodeError(403,'FILE_PATH_NOT_GRANTED')
  }
  const routes: [string, 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH', FileMethod][] = [
    ['/files', 'GET', 'list'],
    ['/files/read', 'GET', 'read'],
    ['/files', 'PUT', 'write'],
    ['/files', 'DELETE', 'delete'],
    ['/files/create', 'POST', 'create'],
    ['/files/rename', 'POST', 'rename'],
    ['/files/move', 'POST', 'move'],
    ['/files/copy', 'POST', 'copy'],
    ['/properties', 'GET', 'propertiesGet'],
    ['/properties', 'PATCH', 'propertiesSet'],
    ['/mods', 'GET', 'mods'],
    ['/mods/:name/enable', 'POST', 'enable'],
    ['/mods/:name/disable', 'POST', 'disable'],
    ['/mods/:name/quarantine', 'POST', 'quarantine'],
    ['/mods/quarantine/:id/restore', 'POST', 'restoreMod'],
    ['/transfers', 'POST', 'begin'],
    ['/transfers/:id/chunks', 'PUT', 'chunk'],
    ['/transfers/:id', 'GET', 'inspect'],
    ['/transfers/:id', 'DELETE', 'cancel'],
    ['/transfers/:id/finish', 'POST', 'finish'],
    ['/transfers/:id/install', 'POST', 'install'],
  ]
  for (const [suffix, method, op] of routes) {
    app.route({
      url: prefix + suffix,
      method,
      preHandler: method === 'GET' ? scoped?.auth??admin : scoped?.write??mutate,
      bodyLimit: op === 'chunk' ? 360 * 1024 : FILE_FRAME,
      ...(op === 'chunk'
        ? {
            config: {
              rateLimit: {
                max: 8192,
                timeWindow: '1 minute',
                keyGenerator: (r: FastifyRequest) => r.ip + ':file-chunks',
              },
            },
          }
        : {}),
      handler: async (req, reply) => {
        const p = req.params as { nodeId: string; serverId: string; name?: string; id?: string },
          actor = req.principal!.userId,
          node = uuid(p.nodeId),
          server = uuid(p.serverId)
        const member=req.principal!.role!=='administrator',body=req.body as Record<string,unknown>|undefined
        const has=(id:OperationId)=>!member||!!scoped?.access.operations(req,node,server).includes(id)
        const extended=member&&has('files.fullScope')
        let cap:OperationId|'admin'=operationCaps[op]??'admin',usesExtended=false
        if(member)authorize(req,node,server,'server.view')
        if(member&&op==='begin'){
          const live=db.get<{n:number}>(sql`SELECT count(*) AS n FROM delegated_transfers WHERE node=${node} AND expires>${Date.now()}`)
          if(live&&live.n>=256)throw new NodeError(429,'TRANSFER_LIMIT')
          const d=transferStart.parse(body)
          cap=d.purpose==='jar'?'extensions.upload':'files.upload'
          if(d.purpose==='file'){ordinaryMutation(d.path,extended);usesExtended=!isShared(d.path)}
        }
        const ticketOps=['chunk','inspect','cancel','finish','install']
        const checkTicket=()=>{
          if(!p.id)throw new NodeError(403,'TRANSFER_NOT_GRANTED')
          const row=db.get<{operation:OperationId;extended:number}>(sql`SELECT operation,extended FROM delegated_transfers WHERE node=${node} AND server=${server} AND user=${actor} AND id=${p.id} AND expires>${Date.now()}`)
          if(!row)throw new NodeError(404,'TRANSFER_NOT_FOUND')
          cap=row.operation
          if(row.extended)authorize(req,node,server,'files.fullScope')
          if(op==='install'&&row.operation!=='extensions.upload')throw new NodeError(403,'TRANSFER_NOT_GRANTED')
          if(op==='install'&&body?.['decision']==='replace')authorize(req,node,server,'extensions.replace')
        }
        if(member&&ticketOps.includes(op))checkTicket()
        authorize(req,node,server,cap)
        if(member){
          const q=req.query as {path?:string},path=body?.['path']
          if(op==='write'){
            if(!extended){if(!channels.get(node)?.lifecycle||!memberTextPath.safeParse(path).success)throw new NodeError(403,'MEMBER_TEXT_NOT_GRANTED')}
            else ordinaryMutation(path,true)
          }else if(op==='create'||op==='delete')ordinaryMutation(path,extended)
          else if(op==='rename'){ordinaryMutation(path,extended);ordinaryMutation(String(path).split('/').slice(0,-1).concat(String(body?.['newName'])).join('/'),extended)}
          else if(op==='move'){ordinaryMutation(body?.['sourcePath'],extended);ordinaryMutation(String(body?.['destinationDirectory'])+'/'+String(body?.['sourcePath']).split('/').at(-1),extended)}
          if(!extended&&(op==='list'||op==='read'))sharedPath(q.path??'',op==='list')
          if(op==='propertiesSet'&&!has('properties.advanced')&&(!body||Object.keys(body).some(k=>!['expectedSha256','motd','difficulty','maxPlayers','viewDistance','simulationDistance','pvp','allowFlight','spawnProtection'].includes(k)&&!(k==='advancedProperties'&&JSON.stringify(body[k])==='{}'))))throw new NodeError(403,'SERVER_PERMISSION_REQUIRED')
        }
        const input = p.id
          ? ['install', 'finish', 'chunk'].includes(op)
            ? { id: uuid(p.id), body: req.body ?? {} }
            : { id: uuid(p.id) }
          : p.name
            ? { name: p.name }
            : method === 'GET'
              ? req.query
              : (req.body ?? {})
        // A browser query can never supply an internal wire capability. The extra response
        // is returned only to an opted-in Admin UI and matching Agent/Supervisor generation.
        const listQuery = op === 'list' ? serverFilePathQuerySchema.parse(req.query) : null
        const profile = listQuery ? fileInventoryProfile(listQuery.path,member,req.headers.accept,channels.get(node)) : 'ordinary'
        if(profile!=='ordinary')authorize(req,node,server,'admin')
        const wireInput = listQuery ? (profile==='v2' ? {...listQuery,inventoryVersion:2} : profile==='v1' ? {path:'',rootHints:true} : listQuery) : input
        const auditable = method !== 'GET' && op !== 'chunk'
        const operationId = randomUUID()
        const audit = (
          phase: 'requested' | 'completed' | 'unconfirmed' | 'rejected',
          outcome: 'success' | 'failure',
        ) => {
          if (auditable)
            db.insert(auditEvents)
              .values({
                actorUserId: actor,
                action: `node.files.${phase}.${op}:${node}:${server}:${operationId}`,
                outcome,
                occurredAt: new Date().toISOString(),
              })
              .run()
        }
        // "requested" confirms admission only. A lost acknowledgement is not proof of failure.
        audit('requested', 'success')
        let value: unknown
        try {
          value = await call(node, server, actor, member&&!extended&&op==='write'?'memberText':op, wireInput)
        } catch (error) {
          audit(
            error instanceof NodeError && error.code === 'FILE_OPERATION_UNCONFIRMED' ? 'unconfirmed' : 'rejected',
            'failure',
          )
          throw error
        }
        authorize(req,node,server,cap)
        if(profile!=='ordinary')authorize(req,node,server,'admin')
        if(op==='list')value=projectFileList(value,profile)
        if(member&&extended)authorize(req,node,server,'files.fullScope')
        if(member&&ticketOps.includes(op))checkTicket()
        if(member)authorize(req,node,server,'server.view')
        if(member&&op==='begin'){
          const id=cursor.parse(value).id
          db.transaction(tx=>{
            tx.run(sql`DELETE FROM delegated_transfers WHERE expires<=${Date.now()}`)
            if(tx.get<{n:number}>(sql`SELECT count(*) AS n FROM delegated_transfers WHERE node=${node}`)!.n>=256)throw new NodeError(429,'TRANSFER_LIMIT')
            tx.run(sql`INSERT INTO delegated_transfers VALUES(${id},${node},${server},${actor},${cap},${Number(usesExtended)},${Date.now()+3600000})`)
          })
        }
        if(member&&p.id&&(op==='cancel'||op==='install'||(op==='finish'&&cap==='files.upload')))db.run(sql`DELETE FROM delegated_transfers WHERE node=${node} AND server=${server} AND user=${actor} AND id=${p.id}`)
        if(member&&(op==='list'||op==='create'||op==='move'||op==='rename'||op==='finish'&&cap==='files.upload'||op==='delete')){
          const raw=op==='delete'?(value as {inventory:unknown}).inventory:value,list=serverFileListSchema.parse(raw)
          const edit=has('files.edit')
          const inventory={...list,inventoryVersion:undefined,protectedRoots:undefined,trashCount:0,canCreate:has('files.create'),canUpload:has('files.upload'),entries:list.entries.filter(e=>!e.nodeView&&(extended||isShared(e.path))).map(e=>({...e,canEdit:e.canEdit&&edit&&(extended||memberTextPath.safeParse(e.path).success),canTrash:e.canTrash&&has('files.delete'),canRename:e.canRename&&has('files.rename')}))}
          value=op==='delete'?{...(value as object),inventory}:inventory
        }
        if(member&&op==='read'){
          const item=serverFileReadSchema.parse(value)
          if(item.contentState==='editable'&&(!has('files.edit')||!extended&&(!channels.get(node)?.lifecycle||!memberTextPath.safeParse(item.path).success)))value={...item,contentState:'read-only'}
        }
        if(member&&(op==='propertiesGet'||op==='propertiesSet')){
          const {properties}=serverPropertiesResultSchema.parse(value)
          value={properties:{...properties,advancedProperties:has('properties.advanced')?properties.advancedProperties:{},unknownKeys:[],unsupportedKeys:[],protectedProperties:[],backups:[]}}
        }
        audit('completed', 'success')
        reply.header('cache-control', 'private, no-store')
        switch (op) {
          case 'begin':
          case 'inspect':
            return cursor.parse(value)
          case 'chunk':
            return z.object({ offset: z.number().int().nonnegative() }).parse(value)
          case 'cancel':
            return z.object({ cancelled: z.literal(true) }).parse(value)
          case 'list':
          case 'move':
          case 'copy':
          case 'create':
          case 'rename':
            return serverFileListSchema.parse(value)
          case 'delete':
            return z.object({ item: serverFileTrashSchema, inventory: serverFileListSchema }).parse(value)
          case 'read':
          case 'write':
            return serverFileReadSchema.parse(value)
          case 'propertiesGet':
          case 'propertiesSet':
            return serverPropertiesResultSchema.parse(value)
          case 'mods':
          case 'enable':
          case 'disable':
          case 'quarantine':
          case 'restoreMod':
            return serverModsInventoryResultSchema.parse(value)
          case 'finish':
            return z.union([serverFileListSchema, serverJarUploadPreviewSchema]).parse(value)
          case 'install':
            return serverJarUploadResultSchema.parse(value)
        }
      },
    })
  }
  const workspaceOnline=(id:string)=>!!connected(id)&&channels.get(id)?.workspace===true
  const workRoutes={sessions:'wsSessions',logs:'wsLogs',players:'wsPlayers',lists:'wsLists'} as const
  for(const [suffix,method] of Object.entries(workRoutes)){
    app.get(prefix+'/workspace/'+suffix,{preHandler:scoped?.auth??admin},async(req,reply)=>{
      const p=req.params as {nodeId:string;serverId:string},node=uuid(p.nodeId),server=uuid(p.serverId)
      const cap=method==='wsLogs'||method==='wsSessions'?'logs.view':'players.view';authorize(req,node,server,cap)
      if(!workspaceOnline(node))throw new NodeError(503,'WORKSPACE_UNAVAILABLE')
      const q=method==='wsLogs'?workspaceLogQuery.safeParse(req.query):z.object({}).strict().safeParse(req.query)
      if(!q.success)throw new NodeError(400,'INVALID_WORKSPACE_QUERY')
      const v=await call(node,server,req.principal!.userId,method,q.data)
      reply.header('Cache-Control','private, no-store')
      authorize(req,node,server,cap)
      switch(method){
        case 'wsSessions':return serverConsoleSessionsResponseSchema.parse(v)
        case 'wsLogs':{
          const r=serverConsoleResponseSchema.parse(v)
          if(r.sessionId!==(q.data as {sessionId:string}).sessionId || r.entries.length>24)throw new NodeError(502,'INVALID_LOG_REPLY')
          return r
        }
        case 'wsPlayers': {
          const r=serverPlayerListResultSchema.parse(v)
          if(r.players.serverId!==server)throw new NodeError(502,'INVALID_PLAYER_REPLY')
          return r
        }
        case 'wsLists':return workspaceLists.parse(v)
      }
    })
  }
  // Stream oldest-first against a fixed retained watermark. Don't build an archive, read a
  // system log or keep an unbounded copy in RAM for a slow browser.
  let exports=0
  app.get(prefix+'/workspace/download',{preHandler:scoped?.auth??admin},async(req,reply)=>{
    const p=req.params as {nodeId:string;serverId:string},node=uuid(p.nodeId),server=uuid(p.serverId),user=req.principal!.userId
    authorize(req,node,server,'logs.download')
    const q=z.object({sessionId:z.union([z.uuid(),z.literal('legacy')])}).strict().safeParse(req.query)
    if(!q.success)throw new NodeError(400,'INVALID_WORKSPACE_QUERY')
    if(!workspaceOnline(node))throw new NodeError(503,'WORKSPACE_UNAVAILABLE')
    if(exports>=4)throw new NodeError(429,'EXPORT_BUSY')
    const {sessionId}=q.data
    const retained=serverConsoleSessionsResponseSchema.parse(await call(node,server,user,'wsSessions',{})).sessions.find(x=>x.id===sessionId)
    if(!retained)throw new NodeError(404,'CONSOLE_SESSION_NOT_FOUND')
    if(exports>=4)throw new NodeError(429,'EXPORT_BUSY')
    exports++
    const gen=connected(node)?.s.id, high=retained.latestEntryId??0
    const stream=Readable.from((async function*(){
      let cursor=0,count=0
      while(cursor<high && count<5000){
        const account=db.select({enabled:users.enabled,role:users.role,revoked:sessions.revokedAt,expires:sessions.expiresAt,user:sessions.userId})
          .from(sessions).innerJoin(users,eq(users.id,sessions.userId)).where(eq(sessions.tokenHash,req.principal!.tokenHash)).get()
        if(!account?.enabled||account.user!==user||(!scoped&&account.role!=='administrator')||account.revoked||Date.parse(account.expires)<=Date.now())
          throw new NodeError(403,'ACCESS_REVOKED')
        authorize(req,node,server,'logs.download')
        if(!workspaceOnline(node)||gen!==connected(node)?.s.id)throw Error('EXPORT_INTERRUPTED')
        const r=serverConsoleResponseSchema.parse(await call(node,server,user,'wsLogs',{sessionId,forward:true,after:cursor,limit:24}))
        if(r.sessionId!==sessionId||r.entries.length>24||!r.entries.length)throw Error('EXPORT_INTERRUPTED')
        for(const e of r.entries){
          if(e.id<=cursor)throw Error('INVALID_LOG_REPLY')
          if(e.id>high){if(count!==retained.entryCount)throw Error('EXPORT_RETENTION_CHANGED');return}
          cursor=e.id;count++
          authorize(req,node,server,'logs.download')
          yield JSON.stringify(e)+'\n'
        }
      }
      if(count!==retained.entryCount)throw Error('EXPORT_RETENTION_CHANGED')
    })())
    const deadline=setTimeout(()=>stream.destroy(new Error('EXPORT_TIMEOUT')),120000);deadline.unref()
    stream.once('close',()=>{clearTimeout(deadline);exports--})
    reply.raw.once('close',()=>stream.destroy())
    return reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff').header('Content-Disposition','attachment; filename="minecraft-session-'+sessionId+'.jsonl"').type('application/x-ndjson').send(stream)
  })
  const portPreflightOnline=(id:string)=>!!connected(id)&&channels.get(id)?.portPreflight===true
  app.post('/api/v1/admin/nodes/:nodeId/port-preflight', {preHandler:mutate, bodyLimit:256, config:{rateLimit:{max:30,timeWindow:'1 minute'}}}, async(req,reply)=>{
    reply.header('Cache-Control','private, no-store')
    const node=uuid((req.params as {nodeId:string}).nodeId), input=portPreflightInput.safeParse(req.body)
    if (!input.success) throw new NodeError(400,'INVALID_GAME_PORT')
    const channel = connected(node)
    if (!channel) throw new NodeError(503,'REMOTE_FILES_OFFLINE')
    if (!portPreflightOnline(node)) throw new NodeError(409,'NODE_PORT_CHECK_UNSUPPORTED')
    // Node-scoped request: it must work before the first game is registered and
    // must not take a caller-supplied host, another node or an arbitrary server ID.
    const response=portPreflightResult.safeParse(await dispatch(node,node,req.principal!.userId,'portPreflight',input.data))
    await admin(req,reply); if (reply.sent) return reply
    if (connected(node)?.ws !== channel.ws || !response.success || response.data.port !== input.data.port) throw new NodeError(503,'NODE_PORT_CHECK_UNCONFIRMED')
    return response.data
  })
  const dataOnline=(id:string)=>!!connected(id)&&channels.get(id)?.worlds===true
  const configOnline=(id:string)=>dataOnline(id)&&channels.get(id)?.config===true
  const lifecycleOnline=(id:string)=>dataOnline(id)&&channels.get(id)?.lifecycle===true
  const delegatedLaunchOnline=(id:string)=>configOnline(id)&&channels.get(id)?.delegatedLaunch===true
  registerDataRoutes(app,db,prefix,admin,mutate,call,dataOnline,configOnline,scoped,lifecycleOnline,delegatedLaunchOnline)
  const waitingForSnapshot = new Map<string, number>()
  let waitingDownloads=0
  // Downloads must not share an admission bucket with dashboard/telemetry polling.
  // Keep a coarse pre-authentication peer limit, then a smaller limit shared by both
  // download routes per authenticated account. Forwarded headers are not identities.
  const userDownloads = app.createRateLimit({
    max: 30, timeWindow: '1 minute', keyGenerator: req => req.principal!.userId,
  })
  const admitDownload: Guard = async (req, reply) => {
    const budget = await userDownloads(req)
    if (!budget.isAllowed && budget.isExceeded) {
      reply.header('retry-after', String(Math.max(1, budget.ttlInSeconds)))
      throw new NodeError(429, 'DOWNLOAD_RATE_LIMITED')
    }
  }
  for(const archive of [false,true])app.get(prefix + (archive?'/backups/:backupId/download':'/files/download'), {
    config: { rateLimit: { max: 240, timeWindow: '1 minute' } },
    preHandler: [scoped?.auth??admin, admitDownload],
  }, async (req, reply) => {
    const p = req.params as { nodeId: string; serverId: string },
      node = uuid(p.nodeId),
      server = uuid(p.serverId),
      user = req.principal!.userId
    const cap=archive?'backups.download':'files.download';const checkDownload=()=>{authorize(req,node,server,cap);if(!archive&&!isShared((req.query as {path?:string}).path))authorize(req,node,server,'files.fullScope')};checkDownload()
    if(!archive&&req.principal!.role!=='administrator'&&!scoped!.access.operations(req,node,server).includes('files.fullScope'))sharedPath((req.query as {path?:unknown}).path)
    const backupId=archive?uuid((req.params as {backupId:string}).backupId):undefined
    if(archive && !dataOnline(node))throw new NodeError(503,'REMOTE_DATA_OFFLINE')
    const path = archive?'mmsmanager-'+server+'-'+backupId+'.mmsbackup':(req.query as { path?: string }).path
    if (typeof path !== 'string' || !path || path.length > 2048) throw new NodeError(400, 'INVALID_PATH')
    const getSnapshot=async()=>{
      if(!archive) {
        const key=node+':'+server, pauses=[150,350,750], cancellation=new AbortController()
        const stop=()=>cancellation.abort()
        reply.raw.once('close',stop)
        let queued=false
        try {
          for(let attempt=0;;attempt++){
            if(reply.raw.destroyed || cancellation.signal.aborted)throw new NodeError(409,'TRANSFER_CANCELLED')
            checkDownload()
            try { return snapshot.parse(await call(node,server,user,'download',{path})) }
            catch(error) {
              // This exact refusal precedes snapshot admission. Do not retry unknown outcomes,
              // lost acknowledgements, quotas, archive creation or any file mutation.
              if(!(error instanceof NodeError) || error.code!=='SERVER_FILE_BUSY')throw error
              const wait=pauses[attempt]
              if(wait===undefined || !queued && (waitingDownloads>=16 || (waitingForSnapshot.get(key)??0)>=2)){
                reply.header('retry-after','1');throw error
              }
              if(!queued){queued=true;waitingDownloads++;waitingForSnapshot.set(key,(waitingForSnapshot.get(key)??0)+1)}
              await delay(wait,undefined,{signal:cancellation.signal})
            }
          }
        }finally{
          reply.raw.off('close',stop)
          if(queued){waitingDownloads--;const count=(waitingForSnapshot.get(key)??1)-1;if(count)waitingForSnapshot.set(key,count);else waitingForSnapshot.delete(key)}
        }
      }
      const {ticket}=z.object({ticket:z.uuid()}).strict().parse(await call(node,server,user,'backupDownload',{id:backupId}))
      const cacheSchema=snapshot.extend({size:z.number().int().min(0).max(256*1024**3)})
      const ready=z.discriminatedUnion('ready',[z.object({ready:z.literal(false)}).strict(),z.object({ready:z.literal(true),snapshot:cacheSchema}).strict()])
      const until=Date.now()+6*3600_000
      try{
        while(!reply.raw.destroyed && Date.now()<until){
          const account=db.select({enabled:users.enabled,role:users.role}).from(users).where(eq(users.id,user)).get()
          if(scoped)checkDownload();else if(!account?.enabled||account.role!=='administrator')throw new NodeError(403,'ACCESS_REVOKED')
          const item=ready.parse(await call(node,server,user,'backupReady',{id:ticket}))
          if(item.ready)return item.snapshot
          await delay(350)
        }
        throw new NodeError(503,'BACKUP_VERIFICATION_TIMEOUT')
      }catch(error){void call(node,server,user,'release',{id:ticket}).catch(()=>{});throw error}
    }
    const s = await getSnapshot(), etag='"'+s.sha256+'"'
    let releasing = false
    const release = () => {
      if (releasing) return
      releasing = true
      const end = Date.now() + 60_000
      const attempt = () => {
        void call(node, server, user, 'release', { id: s.id }).catch((e: unknown) => {
          if (Date.now() < end && !(e instanceof NodeError && e.code === 'TRANSFER_NOT_FOUND'))
            setTimeout(attempt, 2000).unref()
        })
      }
      attempt()
    }
    if(reply.raw.destroyed){release();return}
    try{checkDownload()}catch(error){release();throw error}
    let start = 0
    if (req.headers.range) {
      const m = /^bytes=(\d+)-$/.exec(req.headers.range)
      if (!m || req.headers['if-match'] !== etag) {
        release()
        throw new NodeError(412, 'TRANSFER_SOURCE_CHANGED')
      }
      start = Number(m[1])
      if (!Number.isSafeInteger(start) || start < 0 || start >= s.size) {
        release()
        throw new NodeError(416, 'TRANSFER_OFFSET')
      }
      reply.code(206).header('content-range', `bytes ${start}-${s.size - 1}/${s.size}`)
    }
    reply
      .header('content-type', 'application/octet-stream')
      .header('content-length', s.size - start)
      .header('etag', etag)
      .header('x-content-sha256', s.sha256)
      .header('accept-ranges', 'bytes')
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
    reply.header(
      'content-disposition',
      'attachment; filename="server-file"; filename*=UTF-8\'\'' +
        encodeURIComponent(path.split('/').pop()!).replace(/[!'()*]/g, (x) => '%' + x.charCodeAt(0).toString(16)),
    )
    const stream = Readable.from(
      (async function* () {
        const hash = createHash('sha256')
        try {
          for (let pos = start; pos < s.size; ) {
            const account = db
              .select({ enabled: users.enabled, role: users.role })
              .from(users)
              .where(eq(users.id, user))
              .get()
            if(scoped)checkDownload();else if (!account?.enabled || account.role !== 'administrator') throw new NodeError(403, 'ACCESS_REVOKED')
            const chunk = pulled.parse(await call(node, server, user, 'pull', { id: s.id, offset: pos })),
              bytes = Buffer.from(chunk.data, 'base64')
            if (
              chunk.offset !== pos ||
              !bytes.length ||
              bytes.length > CHUNK_BYTES ||
              pos + bytes.length > s.size ||
              createHash('sha256').update(bytes).digest('hex') !== chunk.sha256
            )
              throw new NodeError(502, 'TRANSFER_INTEGRITY')
            pos += bytes.length
            hash.update(bytes)
            if (!start && pos === s.size && hash.digest('hex') !== s.sha256)
              throw new NodeError(502, 'TRANSFER_INTEGRITY')
            checkDownload()
            yield bytes
          }
        } finally {
          release()
        }
      })(),
      { objectMode: false, highWaterMark: CHUNK_BYTES },
    )
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) {
        stream.destroy()
        release()
      }
    })
    return reply.send(stream)
  })
  return {...port,portPreflightOnline,dataOnline,workspaceOnline,configOnline,lifecycleOnline,delegatedLaunchOnline}
}
