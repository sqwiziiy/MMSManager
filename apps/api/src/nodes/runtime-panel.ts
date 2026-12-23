import { reconcileOperationInventory,explicitState,retainedPermit, registerDelegation, allOperations } from '../auth/delegation.js'
import { remoteOperation,type RemoteAccess } from './access.js'
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'drizzle-orm'
import { nodeIdSchema } from '@mmsmanager/shared/agent'
import {
  fromAgent,freshWorkspaceId,
  proof,
  receipt,
  remoteAction,
  type Receipt,
  type Lines,
  type RuntimeServer,
} from '@mmsmanager/shared/remote'
import { registerFileChannel } from './file-panel.js'
import { TelemetryStore } from './telemetry-store.js'
import { serverConsoleResponseSchema,serverConsoleSessionsResponseSchema,DEFAULT_MONITORING_SETTINGS, type MonitoringSettings } from '@mmsmanager/shared'
import { auditEvents } from '../db/schema.js'
import type { AppDatabase } from '../db/client.js'
import { NodeError, type NodeStore } from './store.js'

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>
type Session = {
  ws: WebSocket
  id: string
  key: string
  stamp: string
  seen: number
  synced: boolean
  watches: Map<string, { id: string; lines: Lines; until: number }>
  telemetryDeadline: number | null
  telemetry: boolean
  settings: string
  serialized: string
}
const MAX_WIRE = 192 * 1024
const checkedId = (x: unknown) => {
  const r = nodeIdSchema.safeParse(x)
  if (!r.success) throw new NodeError(400, 'INVALID_ID')
  return r.data
}
export function registerRemoteRuntime(
  app: FastifyInstance,
  db: AppDatabase,
  nodes: NodeStore,
  origin: string,
  admin: Guard,
  mutate: Guard,
  settings: () => MonitoringSettings = () => DEFAULT_MONITORING_SETTINGS,
  timeZone = 'UTC',
  scoped?:{auth:Guard;write:Guard;access:RemoteAccess},
) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE, perMessageDeflate: false })
  const sessions = new Map<string, Session>()
  const telemetry = new TelemetryStore(db)
  telemetry.restart()
  // Fleet polling shares an authenticated account budget, not the general API or
  // download budget. The separate pre-auth peer cap also covers invalid sessions.
  const pollUser = app.createRateLimit({max: 240, timeWindow: '1 minute', keyGenerator: r=>r.principal!.userId})
  const pollPeer = app.createRateLimit({max: 1800, timeWindow: '1 minute', keyGenerator: r=>r.ip})
  const checkPollBudget = (limit: typeof pollPeer) => async (req: FastifyRequest, reply: FastifyReply) => {
    const budget = await limit(req)
    if (!budget.isAllowed && budget.isExceeded) {
      reply.header('retry-after', String(Math.max(1,budget.ttlInSeconds)))
      throw new NodeError(429, 'POLL_RATE_LIMITED')
    }
  }
  const observation = {config:{rateLimit:false as const},onRequest:checkPollBudget(pollPeer),
    preHandler:[scoped?.auth??admin,checkPollBudget(pollUser)]}
  telemetry.register(app, admin, (id) => !!available(id), timeZone,scoped?{gate:scoped.auth,permits:(req,node,server)=>scoped.access.permissions(req,node,server).viewStatistics}:undefined,observation)
  // Optional protocol extension, explicitly negotiated both ways at the TLS upgrade.
  // Never send new frame types to legacy agents/panels with strict parsers.
  const diagnosticsWire=new WeakSet<WebSocket>(), capable = new WeakSet<WebSocket>(), workspaceWire=new WeakSet<WebSocket>(), knownWorkspace=new Map<string,boolean>()
  sockets.on('headers', (headers, req) => {
    if(req.headers['x-mms-process-exit']==='1')headers.push('X-MMS-Process-Exit: 1')
    if(req.headers['x-mms-workspace']==='1') headers.push('X-MMS-Workspace: 1')
    if (req.headers['x-mms-telemetry'] === '1') headers.push('X-MMS-Telemetry: 1', 'X-MMS-History: 2')
  })
  const interrupted = new Set<string>()
  const pending = new Map<string, { node: string; server: string; done: (v: Lines) => void }>()
  const keyOf = (node: string) => nodes.runtimeKey(node)
  const get = (node: string, id: string) =>
    db.get<Receipt>(
      sql`SELECT id,status,error,server_id AS serverId FROM remote_commands WHERE node=${node} AND id=${id}`,
    )
  // Legacy wire receipts deliberately stay readable by mixed deployments. At the HTTP
  // boundary an unverified game action is terminal, *not* success or permission to replay.
  function publicResult(node:string,id:string){
    const r=get(node,id)
    if(!r||r.status!=='succeeded')return r
    if(r.error==='GAME_RESULT_UNVERIFIED')return {...r,status:'unverified',effect:'stdin-written'}
    const row=db.get<{action:string}>(sql`SELECT action FROM remote_commands WHERE node=${node} AND id=${id}`)
    const type=row?JSON.parse(row.action).type:null
    return type==='minecraft'||type==='console'?{...r,effect:'stdin-written'}:type==='player'?{...r,effect:'game-confirmed'}:r
  }
  function available(node: string) {
    const s = sessions.get(node)
    return s?.ws.readyState === WebSocket.OPEN && s.synced && Date.now() - s.seen < 10_000 && keyOf(node) === s.key
      ? s
      : undefined
  }
  function send(ws: WebSocket, obj: unknown) {
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_WIRE) {
      ws.terminate()
      return false
    }
    ws.send(JSON.stringify(obj))
    return true
  }
  function current(node: string) {
    const row = db.get<{ inventory: string }>(sql`SELECT inventory FROM remote_inventory WHERE node=${node}`)
    return JSON.parse(row?.inventory ?? '[]') as RuntimeServer[]
  }
  // A previous panel may have died after sending but before recording a reply.
  // Never send an outstanding mutation to a new session. Query its durable receipt instead.
  db.run(
    sql`UPDATE remote_commands SET status='unknown',error='SESSION_INTERRUPTED' WHERE status IN ('queued','received')`,
  )
  const files=registerFileChannel(app,db,origin,admin,mutate,available,(n,id)=>current(n).some(s=>s.id===id&&s.managed),scoped,(n,id)=>current(n).some(s=>s.id===id))
  app.server.on('upgrade', (req, socket, head) => {
    if(req.url==='/api/v1/agent/files')return
    if (
      req.url !== '/api/v1/agent/runtime' ||
      !origin.startsWith('https://') ||
      req.headers.cookie ||
      req.headers.authorization ||
      req.headers.origin ||
      req.headers['sec-fetch-site'] ||
      sockets.clients.size >= 144
    ) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      if(req.headers['x-mms-process-exit']==='1')diagnosticsWire.add(ws)
      if(req.headers['x-mms-workspace']==='1') workspaceWire.add(ws)
      if (req.headers['x-mms-telemetry'] === '1') capable.add(ws)
      sockets.emit('connection', ws)
    })
  })
  sockets.on('connection', (ws) => {
    const nonce = randomBytes(32).toString('base64url'),
      sid = randomUUID()
    let node = '',
      stamp = '',
      authKey = '',
      lastHistory = 0,
      lastSample = 0,
      count = 0,
      window = Date.now()
    const authTimer = setTimeout(() => ws.terminate(), 4000)
    ws.on('error', () => ws.terminate())
    send(ws, { type: 'challenge', nonce })
    ws.on('message', (buf, binary) => {
      try {
        if (Date.now() - window > 1000) {
          window = Date.now()
          count = 0
        }
        if (binary || ++count > 128) throw Error('limit')
        const msg = fromAgent.parse(JSON.parse(buf.toString()))
        if (!node) {
          if (msg.type !== 'auth') throw Error('auth')
          const key = keyOf(msg.nodeId)
          if (
            !key ||
            !verify(
              null,
              Buffer.from(proof(msg.nodeId, nonce)),
              createPublicKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'spki' }),
              Buffer.from(msg.signature, 'base64url'),
            )
          )
            throw Error('auth')
          node = msg.nodeId
          authKey = key
          stamp = createHash('sha256').update(key).digest('hex')
          if (sessions.has(node)) sessions.get(node)!.ws.terminate()
          sessions.set(node, {
            ws,
            id: sid,
            key,
            stamp,
            seen: Date.now(),
            synced: false,
            telemetry: capable.has(ws),
            settings: '',
            telemetryDeadline: null,
            serialized: '',
            watches: new Map(),
          })
          clearTimeout(authTimer)
          send(ws, { type: 'ready', session: sid })
          return
        }
        const s = sessions.get(node)
        if (s?.ws !== ws || keyOf(node) !== authKey) throw Error('disabled')
        if (msg.type === 'telemetryNow') {
          if (!s.telemetry) throw Error('TELEMETRY_NOT_NEGOTIATED')
          if (Date.now() - lastSample < 500) return // Coalesce adjacent frames at handshake or after a delayed tick.
          lastSample = Date.now()
          try {
            if (telemetry.sample(node, msg.sample))
              s.telemetryDeadline = Date.now() + Math.max(5000, 3 * msg.sample.intervalMs)
          } catch {
            /* A metrics write failure must not tear down the runtime. */
          }
        } else if (msg.type === 'telemetryHistory') {
          if (!s.telemetry) throw Error('TELEMETRY_NOT_NEGOTIATED')
          if (Date.now() - lastHistory < 500) return // No ACK: the source retains its exact batch.
          lastHistory = Date.now()
          try {
            if (!telemetry.ingest(node, msg.batch)) return // quota back-pressure: retry this batch, leave live streams untouched
          } catch (err) {
            if (err && typeof err === 'object' && 'code' in err && String(err.code).startsWith('SQLITE')) return
            throw err
          }
          send(ws, { type: 'telemetryAck', id: msg.batch.id })
        } else if (msg.type === 'inventory') {
          if(!diagnosticsWire.has(ws)&&msg.servers.some(s=>s.lastExit))throw Error('PROCESS_DIAGNOSTICS_NOT_NEGOTIATED')
          const json = JSON.stringify(msg.servers)
          if (!s.synced || json !== s.serialized)
            reconcileOperationInventory(db,node,json)
          s.serialized = json
          knownWorkspace.set(node,workspaceWire.has(ws))
          s.synced = true
          s.seen = Date.now()
        } else if (msg.type === 'receipt') {
          const r = msg.receipt
          if (r.status === 'queued') throw Error('invalid receipt')
          const row = db.get<{ action: string; session: string }>(
            sql`SELECT action,session FROM remote_commands WHERE node=${node} AND id=${r.id} AND key_fingerprint=${stamp} AND status IN ('queued','received','unknown')`,
          )
          if (!row) return
          const a = remoteAction.parse(JSON.parse(row.action))
          if ('serverId' in a && r.serverId !== a.serverId) throw Error('wrong server')
          if (row.session !== sid && r.status === 'received') return
          db.run(
            sql`UPDATE remote_commands SET status=${r.status},error=${r.error},server_id=${r.serverId} WHERE id=${r.id} AND node=${node}`,
          )
        } else if (msg.type === 'logs') {
          const p = pending.get(msg.id)
          if (p?.node === node && p.server === msg.serverId) {
            for (const [id, w] of s.watches) if (w.until < Date.now()) s.watches.delete(id)
            if (s.watches.has(msg.serverId) || s.watches.size < 8)
              s.watches.set(msg.serverId, { id: msg.id, lines: msg.lines, until: Date.now() + 5400 })
            p.done(msg.lines)
          }
        } else if (msg.type === 'tail') {
          const w = s.watches.get(msg.serverId)
          if (w?.id === msg.id && w.until > Date.now()) {
            const previous = w.lines.at(-1)?.seq ?? 0
            if (msg.lines.some((v, i) => v.seq <= (i ? msg.lines[i - 1]!.seq : previous)))
              throw Error('Invalid tail cursor')
            w.lines = w.lines.concat(msg.lines).slice(-72)
          }
        } else throw Error('unexpected')
      } catch {
        ws.terminate()
      }
    })
    ws.on('close', () => {
      clearTimeout(authTimer)
      if (!node) return
      if (sessions.get(node)?.ws === ws) {
        sessions.delete(node)
        if (capable.has(ws))
          try {
            telemetry.disconnect(node)
          } catch {
            /* a panel restart uses the last durable reception */
          }
      }
      interrupted.add(sid)
      try {
        recordDisconnect(sid)
      } catch {
        /* Retain the session ID for the next maintenance tick. */
      }
    })
  })
  function recordDisconnect(sid: string) {
    db.run(
      sql`UPDATE remote_commands SET status='unknown',error='SESSION_INTERRUPTED' WHERE session=${sid} AND status IN ('queued','received')`,
    )
    interrupted.delete(sid)
  }
  // The old fixed newest-48 query could permanently mask a valid receipt behind
  // 48 unknowns. Ask only for receipts, never re-send the command's run frame.
  // Keep the scan position across transport replacements, not across panel restarts.
  type Unsettled = 'queued' | 'received' | 'unknown'
  type Position = { at: number; seq: number }
  type Candidate = Position & { id: string; fingerprint: string }
  type Positions = Partial<Record<Unsettled, Position>>
  const receiptCursors = new Map<string, { fingerprint: string; positions: Positions }>()
  function receiptChecks(node: string, fingerprint: string, now: number): string[] {
    const prior = receiptCursors.get(node)
    const positions: Positions = prior?.fingerprint === fingerprint ? prior.positions : {}
    const ids: string[] = []
    let remaining = 48 // existing wire limit
    // Match the supervisor's 30-day terminal-receipt retention window.
    const floor = now - 30 * 86400_000
    for (const status of ['queued', 'received', 'unknown'] as const) {
      // Unanswered historical commands cannot crowd out fresh admissions.
      const limit = status === 'unknown' ? remaining : 16
      const previous = positions[status]
      const cursor = previous && previous.at >= floor ? previous : undefined
      const select = sql`SELECT id, created AS at, rowid AS seq, key_fingerprint AS fingerprint
        FROM remote_commands WHERE node=${node} AND status=${status}`
      // The existing (node,status,created) index includes rowid as its final key.
      // Seek ties separately so many identical timestamps never require OFFSET or
      // repeatedly scanning them. Filter retired keys *after* the bounded seeks.
      const rows = cursor ? db.all<Candidate>(sql`${select} AND created=${cursor.at}
        AND rowid<${cursor.seq} ORDER BY created DESC,rowid DESC LIMIT ${limit}`) : []
      if (rows.length < limit) {
        const before = cursor ? sql`AND created<${cursor.at}` : sql``
        rows.push(...db.all<Candidate>(sql`${select} AND created>=${floor} ${before}
          ORDER BY created DESC,rowid DESC LIMIT ${limit - rows.length}`))
      }
      for (const row of rows) if (row.fingerprint === fingerprint) ids.push(row.id)
      remaining -= rows.length
      if (rows.length === limit) {
        const last = rows[rows.length - 1]!
        positions[status] = { at: last.at, seq: last.seq }
      } else delete positions[status]
    }
    receiptCursors.delete(node)
    if (Object.keys(positions).length) {
      // A revoked node can be removed while disconnected. Bound historical cursors
      // even across arbitrary registrations; evicting one restarts only a read scan.
      if (receiptCursors.size >= 128) receiptCursors.delete(receiptCursors.keys().next().value!)
      receiptCursors.set(node, { fingerprint, positions })
    }
    return ids
  }
  let ticks = 0
  const maintain = () => {
    for (const sid of interrupted) recordDisconnect(sid)
    ticks++
    db.run(
      sql`UPDATE remote_commands SET status='unknown',error='ACK_NOT_CONFIRMED' WHERE status='queued' AND deadline<${Date.now()}`,
    )

    for (const [node, s] of sessions) {
      if (keyOf(node) !== s.key || Date.now() - s.seen > 12_000) {
        s.ws.terminate()
        continue
      }
      if (ticks % 2 === 0) s.ws.ping()
      if (s.telemetry) {
        if (s.telemetryDeadline !== null && Date.now() > s.telemetryDeadline) {
          try {
            telemetry.disconnect(node, 'sampling', s.telemetryDeadline)
            s.telemetryDeadline = null
          } catch {
            /* retry next tick */
          }
        }
        const cfg = settings(),
          encoded = JSON.stringify(cfg)
        if (s.settings !== encoded) {
          send(s.ws, { type: 'telemetrySettings', settings: cfg })
          s.settings = encoded
        }
      }
      const ids = receiptChecks(node, s.stamp, Date.now())
      if (ids.length) send(s.ws, { type: 'check', ids })
    }
    if (ticks % 60 === 0)
      try {
        for (const id of nodes.ids()) telemetry.prune(id)
      } catch {
        /* Defer optional telemetry retention; never break healthy runtime sessions. */
      }
    if (ticks % 3600 === 0)
      db.run(
        sql`DELETE FROM remote_commands WHERE created<${Date.now() - 30 * 86400_000} AND status IN ('expired','succeeded','failed')`,
      )
  }
  const timer = setInterval(() => {
    try {
      maintain()
    } catch {
      // Do not dispatch while credentials or receipts cannot be checked.
      for (const s of sessions.values()) s.ws.terminate()
    }
  }, 1000)
  timer.unref()
  app.addHook('preClose', async () => {
    clearInterval(timer)
    for (const ws of sockets.clients) ws.terminate()
    await new Promise<void>((done) => sockets.close(() => done()))
  })
  const knownConfig=new Set<string>()
  const prefix = '/api/v1/admin/nodes'
  if(scoped)registerDelegation(app,db,prefix+'/:nodeId/servers/:serverId/delegation',undefined,admin,mutate,scoped.auth,scoped.write,(n,s)=>{
    const v=current(n).find(x=>x.id===s);if(!db.get(sql`SELECT 1 FROM agent_nodes WHERE id=${n} AND revoked=0`)||!v||v.generation?.startsWith('lifecycle:')||scoped.access.fenced(n,s))return null
    return allOperations.filter(k=>{
      if(k==='server.view'||k==='statistics.view')return true
      if(!v.managed)return false
      if(['java.select','jvm.edit','ram.edit'].includes(k))return files.delegatedLaunchOnline(n)
      if(k==='files.edit')return files.lifecycleOnline(n)
      if(k==='console.read')return files.workspaceOnline(n)
      if(k.startsWith('process.'))return !!available(n)
      if(k.startsWith('logs.')||k.startsWith('players.')||k==='console.send')return files.workspaceOnline(n)
      if(k.startsWith('extensions.'))return files.online(n)&&['paper','fabric','forge','neoforge'].includes(v.software??'')
      if(k.startsWith('files.')||k.startsWith('properties.'))return files.online(n)
      if(k.startsWith('worlds.')||k.startsWith('backups.'))return files.dataOnline(n)
      if(k.startsWith('software.')||k.startsWith('schedule.'))return files.configOnline(n)
      return files.lifecycleOnline(n)
    })
  })
  scoped?.access.register(app,prefix+'/:nodeId/servers/:serverId',admin,mutate)
  app.get(prefix + '/runtime', observation, async (req,reply) => {
    reply.header('cache-control','private,no-store');const member=req.principal!.role!=='administrator'
    return ({
    nodes: nodes.ids().map((id) => {
      const s = available(id)
      const configOnline=!!s&&files.configOnline(id)
      if(configOnline)knownConfig.add(id);else if(s&&files.online(id))knownConfig.delete(id)
      return {
        id,
        name: nodes.describe(id).name,
        online: !!s,
        ...(!member ? {portPreflightOnline: !!s && files.portPreflightOnline(id)} : {}),
        configOnline,configSupported:knownConfig.has(id),workspaceSupported:knownWorkspace.get(id)===true,workspaceOnline:!!s&&workspaceWire.has(s.ws)&&files.workspaceOnline(id),lifecycleOnline:files.lifecycleOnline(id),filesOnline:files.online(id),worldsOnline:files.dataOnline(id),
        servers: current(id).flatMap(v=>{const permissions=scoped?.access.permissions(req,id,v.id);const retained=member&&v.generation==='lifecycle:retained'&&!!retainedPermit(db,id,v.id,req.principal!.userId);return member&&!permissions?.viewServer&&!retained?[]:[{...v,lifecycleState:v.generation==='lifecycle:retained'?'retained':v.generation==='lifecycle:ambiguous'?'ambiguous':'active',state:s?v.state:'unavailable',permissions,accessRevision:member?undefined:scoped?.access.revision(id,v.id)}]}),
      }
    }).filter(n=>!member||n.servers.length),
  })})
  app.post(prefix + '/:nodeId/commands', { preHandler: scoped?.write??mutate }, async (req, reply) => {
    const node = checkedId((req.params as { nodeId: string }).nodeId),
      parsed = remoteAction.safeParse(req.body)
    if (!parsed.success) throw new NodeError(400, 'INVALID_REMOTE_ACTION')
    const action = parsed.data,
      id = req.headers['idempotency-key'] ? checkedId(req.headers['idempotency-key']).toLowerCase() : randomUUID(),
      str = action.type==='minecraft'
        ? JSON.stringify({...action,command:'sha256:'+createHash('sha256').update(action.command).digest('hex')})
        : JSON.stringify(action)
    if('serverId' in action)scoped?.access.requireOperation(req,node,action.serverId,remoteOperation(action));else if(req.principal!.role!=='administrator')throw new NodeError(403,'FORBIDDEN')
    const previous = db.get<{ action: string; node: string }>(
      sql`SELECT action,node FROM remote_commands WHERE id=${id}`,
    )
    if (previous) {
      if(req.principal!.role!=='administrator'&&!db.get(sql`SELECT 1 FROM security_audit_events WHERE actor_user_id=${req.principal!.userId} AND action=${'node.runtime.'+action.type+':'+node+':'+id}`))throw new NodeError(404,'COMMAND_NOT_FOUND')
      if (previous.node !== node || str !== previous.action) throw new NodeError(409, 'IDEMPOTENCY_CONFLICT')
      return publicResult(node, id)
    }
    if((action.type==='minecraft'||action.type==='player')&&(!req.headers['idempotency-key']||!freshWorkspaceId(id,Date.now())))
      throw new NodeError(409,'FRESH_WORKSPACE_KEY_REQUIRED')
    const session = available(node)
    if (!session) throw new NodeError(409, 'NODE_OFFLINE')
    const server = 'serverId' in action ? current(node).find((v) => v.id === action.serverId) : null
    if ('serverId' in action && !server) throw new NodeError(404, 'REMOTE_SERVER_NOT_FOUND')
    if (server && !server.managed) throw new NodeError(409, 'MANAGED_SERVER_REQUIRED')
    if(action.type==='console'&&workspaceWire.has(session.ws))throw new NodeError(409,'WORKSPACE_GENERATION_REQUIRED')
    if(action.type==='minecraft'||action.type==='player'){
      if(!workspaceWire.has(session.ws)||!files.workspaceOnline(node))throw new NodeError(409,'WORKSPACE_UNAVAILABLE')
      if(server?.state!=='running'||action.generation!==server.generation)throw new NodeError(409,'STATE_CHANGED')
    }
    const now = Date.now(),
      deadline = now + 12_000,
      generation = server?.generation ?? null
    if (
      db.get<{ n: number }>(
        sql`SELECT count(*) AS n FROM remote_commands WHERE node=${node} AND created>${now - 60_000}`,
      )!.n >= 40
    )
      throw new NodeError(429, 'NODE_COMMAND_LIMIT')
    db.transaction((tx) => {
      tx.run(
        sql`INSERT INTO remote_commands(id,node,session,deadline,action,generation,status,server_id,created,key_fingerprint) VALUES(${id},${node},${session.id},${deadline},${str},${generation},'queued',${server?.id ?? null},${now},${session.stamp})`,
      )
      tx.insert(auditEvents)
        .values({
          actorUserId: req.principal!.userId,
          action: `node.runtime.${action.type}:${node}:${id}`,
          outcome: 'success',
          occurredAt: new Date(now).toISOString(),
        })
        .run()
    })
    send(session.ws, {
      type: 'run',
      delivery: { id, nodeId: node, session: session.id, deadline, generation, action },
    })
    return reply.code(202).send(receipt.parse(get(node, id)))
  })
  app.get(prefix + '/:nodeId/commands/:id', { preHandler: scoped?.auth??admin }, async (req) => {
    const p = req.params as { nodeId: string; id: string }
    const r = publicResult(checkedId(p.nodeId), checkedId(p.id).toLowerCase())
    if (!r) throw new NodeError(404, 'COMMAND_NOT_FOUND')
    if(req.principal!.role!=='administrator'){const c=db.get<{action:string}>(sql`SELECT action FROM remote_commands WHERE node=${p.nodeId} AND id=${r.id}`);const a=JSON.parse(c?.action??'null');if(!a?.serverId||!db.get(sql`SELECT 1 FROM security_audit_events WHERE actor_user_id=${req.principal!.userId} AND action=${'node.runtime.'+a.type+':'+p.nodeId+':'+r.id}`))throw new NodeError(404,'COMMAND_NOT_FOUND');scoped!.access.requireOperation(req,p.nodeId,a.serverId,remoteOperation(a))}
    return r
  })
  app.get(prefix + '/:nodeId/servers/:serverId/console', { preHandler: scoped?.auth??admin }, async (req) => {
    const p = req.params as { nodeId: string; serverId: string }
    const node = checkedId(p.nodeId),
      server = checkedId(p.serverId)
    scoped?.access.requireOperation(req,node,server,'console.read')
    if (!current(node).some((s) => s.id === server)) throw new NodeError(404, 'REMOTE_SERVER_NOT_FOUND')
    const s = available(node)
    if (!s) return { online: false, lines: [] }
    const after = Number((req.query as { after?: string }).after ?? 0)
    if (!Number.isSafeInteger(after) || after < 0) throw new NodeError(400, 'INVALID_CURSOR')
    const uid=req.principal!.userId
    if(req.principal!.role==='member'&&explicitState(db,node,server,uid)&&!scoped?.access.operations(req,node,server).includes('logs.view')){
      // Legacy transport tails can span restarts. A live-only grant must never query that feed.
      if(!files.workspaceOnline(node))throw new NodeError(409,'WORKSPACE_UNAVAILABLE')
      const sessions=serverConsoleSessionsResponseSchema.parse(await files.call(node,server,uid,'wsSessions',{})),live=sessions.sessions.find(x=>x.live)
      if(!live)return {online:true,lines:[]}
      const data=serverConsoleResponseSchema.parse(await files.call(node,server,uid,'wsLogs',{sessionId:live.id,after,limit:24}))
      scoped!.access.requireOperation(req,node,server,'console.read')
      if(data.sessionId!==live.id||s!==available(node))throw new NodeError(409,'STATE_CHANGED')
      return {online:true,lines:data.entries.map(e=>({seq:e.id,text:e.message.slice(0,512)}))}
    }
    const watch = s.watches.get(server)
    if (after > 0 && watch && watch.until > Date.now() && watch.lines.some((l) => l.seq === after))
      return { online: true, lines: watch.lines.filter((l) => l.seq > after).slice(0, 24) }
    if (pending.size >= 64) throw new NodeError(429, 'CONSOLE_BUSY')
    const id = randomUUID()
    const lines = await new Promise<Lines>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(new NodeError(503, 'REMOTE_CONSOLE_UNAVAILABLE'))
      }, 3000)
      pending.set(id, {
        node,
        server,
        done: (v) => {
          clearTimeout(timeout)
          pending.delete(id)
          resolve(v)
        },
      })
      send(s.ws, { type: 'logs', id, serverId: server, after })
    })
    scoped?.access.requireOperation(req,node,server,'console.read')
    return { online: true, lines }
  })
}
