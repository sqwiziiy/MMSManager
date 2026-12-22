import { allOperations, explicitState, projectLegacy, userOperations, bumpDelegation, operationForPlayer } from '../auth/delegation.js'
import type { OperationId } from '@mmsmanager/shared'
import { SESSION_IDLE_MS } from '../auth/service.js'
import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { z } from '@mmsmanager/shared/file-link'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { serverAccessPermissionsSchema } from '@mmsmanager/shared'
import { users, auditEvents } from '../db/schema.js'
import type { AppDatabase } from '../db/client.js'
import { NodeError } from './store.js'

const permissionsSchema = z.object({...serverAccessPermissionsSchema.shape, viewStatistics:z.boolean(), viewAutomation:z.boolean(), manageAutomation:z.boolean(), manageWorlds:z.boolean(), downloadBackups:z.boolean()}).strict()
export type RemotePermissions=z.infer<typeof permissionsSchema>
export type RemotePermission=keyof RemotePermissions
export function remoteCommandPermission(command:{type:string;action?:string}): RemotePermission|'admin' {
  if(command.type==='start')return 'startServer'
  if(command.type==='stop')return 'stopServer'
  if(command.type==='restart')return 'restartServer'
  // Moderation must not become an indirect grant of unrestricted game authority.
  if(command.type==='player'&&['kick','ban','pardon','whitelist-add','whitelist-remove','whitelist-list'].includes(command.action??''))return 'moderatePlayers'
  return 'admin'
}
const permissions=(value:boolean)=>Object.fromEntries(Object.keys(permissionsSchema.shape).map(k=>[k,value])) as RemotePermissions
type Guard=(req:FastifyRequest,res:FastifyReply)=>Promise<void>
export class RemoteAccess {
  constructor(private db: AppDatabase,private exists:(node:string,server:string)=>boolean,private now:()=>number=Date.now){}
  account(req:FastifyRequest) {
    const p=req.principal
    if(!p)throw new NodeError(401,'UNAUTHORIZED')
    // Bind every check, including each streamed chunk, to the *actual* still-live session.
    const a=this.db.get<{role:string}>(sql`SELECT u.role FROM users u JOIN sessions s ON s.user_id=u.id WHERE u.enabled=1 AND u.must_change_password=0 AND s.token_hash=${p.tokenHash} AND s.user_id=${p.userId} AND s.revoked_at IS NULL AND s.expires_at>${new Date(this.now()).toISOString()} AND s.last_seen_at>=${new Date(this.now()-SESSION_IDLE_MS).toISOString()}`)
    if(!a)throw new NodeError(403,'ACCESS_REVOKED')
    return a
  }
  revision(n:string,s:string){return this.db.get<{revision:number}>(sql`SELECT revision FROM remote_access_revisions WHERE node=${n} AND server=${s}`)?.revision??0}
  private forUser(n:string,s:string,u:string){
    const row=this.db.get<{permissions:string}>(sql`SELECT permissions FROM remote_access_grants WHERE node=${n} AND server=${s} AND user=${u}`)
    const legacy=row?permissionsSchema.parse(JSON.parse(row.permissions)):permissions(false)
    const v2=explicitState(this.db,n,s,u)
    return v2?projectLegacy(legacy,v2):legacy
  }
  issue(n:string,s:string,actor:string,id:string,ticket:string){
    this.db.transaction(tx=>{
      tx.run(sql`DELETE FROM remote_panel_tickets WHERE expires<=${this.now()}`)
      tx.run(sql`DELETE FROM remote_panel_tickets WHERE id IN (SELECT id FROM remote_panel_tickets WHERE node=${n} ORDER BY expires DESC LIMIT -1 OFFSET 255)`)
      tx.run(sql`INSERT INTO remote_panel_tickets VALUES(${id},${n},${s},${actor},${createHash('sha256').update(ticket).digest('hex')},${this.now()+60000})`)
    })
  }
  admit(n:string,s:string,actor:string,id:string,ticket:unknown,kind:string){
    if(typeof ticket!=='string')throw new NodeError(409,'FRESH_LIFECYCLE_TICKET_REQUIRED')
    this.db.transaction(tx=>{
      if(tx.run(sql`DELETE FROM remote_panel_tickets WHERE id=${id} AND node=${n} AND server=${s} AND actor=${actor} AND digest=${createHash('sha256').update(ticket).digest('hex')} AND expires>${this.now()}`).changes!==1)
        throw new NodeError(409,'LIFECYCLE_TICKET_SPENT_CHECK_RECEIPT')
      this.suspend(n,s,id,kind)
    })
  }
  suspend(n:string,s:string,id:string,kind:string){
    this.db.transaction(tx=>{
      if(tx.get(sql`SELECT 1 FROM remote_access_fences WHERE node=${n} AND server=${s} AND operation=${id}`))return
      tx.run(sql`INSERT INTO remote_access_fences VALUES(${n},${s},${id},${kind}) ON CONFLICT(node,server) DO UPDATE SET operation=excluded.operation,kind=excluded.kind`)
      tx.run(sql`DELETE FROM remote_access_grants WHERE node=${n} AND server=${s}`)
      tx.run(sql`INSERT INTO remote_access_revisions VALUES(${n},${s},1) ON CONFLICT(node,server) DO UPDATE SET revision=revision+1`)
    })
  }
  observe(n:string,s:string,id:string,kind:string,state:string){
    // Never reinstall a revoked grant. Clearing only allows a new explicit delegation.
    if(kind==='serverRestore'&&state==='succeeded')this.db.run(sql`DELETE FROM remote_access_fences WHERE node=${n} AND server=${s} AND operation=${id}`)
    if((kind==='serverUnregister'||kind==='serverDelete')&&state==='failed')this.db.run(sql`DELETE FROM remote_access_fences WHERE node=${n} AND server=${s} AND operation=${id}`)
  }
  fenced(n:string,s:string){return !!this.db.get(sql`SELECT 1 FROM remote_access_fences WHERE node=${n} AND server=${s}`)}
  permissions(req:FastifyRequest,n:string,s:string){
    const a=this.account(req)
    if(!this.exists(n,s))return permissions(false)
    return a.role==='administrator'?permissions(true):this.fenced(n,s)?permissions(false):this.forUser(n,s,req.principal!.userId)
  }
  operations(req:FastifyRequest,n:string,s:string) {
    if(this.account(req).role==='administrator')return [...allOperations]
    return this.exists(n,s)&&!this.fenced(n,s)?userOperations(this.db,n,s,req.principal!.userId).permissions:[]
  }
  requireOperation(req:FastifyRequest,n:string,s:string,k:OperationId|'admin'){
    if(this.account(req).role==='administrator')return
    const rights=this.operations(req,n,s)
    if(!rights.includes('server.view'))throw new NodeError(404,'REMOTE_SERVER_NOT_FOUND')
    if(k==='admin'||!rights.includes(k))throw new NodeError(403,'SERVER_PERMISSION_REQUIRED')
  }
  require(req:FastifyRequest,n:string,s:string,k:RemotePermission|'admin'){
    const a=this.account(req)
    if(a.role==='administrator')return
    const p=this.permissions(req,n,s)
    if(!p.viewServer)throw new NodeError(404,'REMOTE_SERVER_NOT_FOUND')
    if(k==='admin'||!p[k])throw new NodeError(403,'SERVER_PERMISSION_REQUIRED')
  }
  register(app: FastifyInstance,prefix:string,admin:Guard,mutate:Guard){
    const get=(n:string,s:string)=>{
      if(!this.exists(n,s))throw new NodeError(404,'REMOTE_SERVER_NOT_FOUND')
      return {revision:this.revision(n,s),users:this.db.select({userId:users.id,username:users.username,displayName:users.displayName,role:users.role,enabled:users.enabled}).from(users).orderBy(users.usernameKey).limit(500).all().map(row=>({...row,permissions:!row.enabled?permissions(false):row.role==='administrator'?permissions(true):this.forUser(n,s,row.userId)}))}
    }
    const ids=(req:FastifyRequest)=>z.object({nodeId:z.uuid(),serverId:z.uuid()}).strict().parse(req.params)
    app.get(prefix+'/access',{preHandler:admin},async(req,res)=>{const p=ids(req);res.header('cache-control','no-store');return get(p.nodeId,p.serverId)})
    app.put(prefix+'/access',{preHandler:mutate,bodyLimit:8192},async(req,res)=>{
      const {nodeId:n,serverId:s}=ids(req),raw=z.object({userId:z.uuid(),revision:z.number().int().nonnegative(),permissions:permissionsSchema}).strict().safeParse(req.body)
      if(!raw.success)throw new NodeError(400,'INVALID_REMOTE_GRANT')
      const {permissions:p,userId:u,revision}=raw.data
      if(p.manageAutomation||p.controlLifecycle||p.sendConsoleCommands||p.manageMods||p.manageFiles&&!p.viewFiles||
        (!p.viewServer&&Object.values(p).some(Boolean))||p.manageSettings&&!p.viewSettings||p.moderatePlayers&&!p.viewPlayers||p.manageWorlds&&!p.viewWorlds||p.manageAutomation&&!p.viewAutomation||(p.downloadBackups||p.createBackups)&&!p.viewBackups)
        throw new NodeError(400,'INVALID_REMOTE_GRANT')
      if(!this.exists(n,s))throw new NodeError(404,'REMOTE_SERVER_NOT_FOUND')
      if(this.fenced(n,s))throw new NodeError(409,'LIFECYCLE_ACCESS_SUSPENDED')
      this.db.transaction(tx=>{
        if(explicitState(this.db,n,s,u))throw new NodeError(409,'DELEGATION_EDITOR_REQUIRED')
        bumpDelegation(this.db,n,s)
        const target=tx.select({enabled:users.enabled,role:users.role}).from(users).where(eq(users.id,u)).get()
        if(!target?.enabled||target.role!=='member')throw new NodeError(400,'ACCESS_USER_NOT_FOUND')
        tx.run(sql`INSERT OR IGNORE INTO remote_access_revisions VALUES(${n},${s},0)`)
        if(tx.run(sql`UPDATE remote_access_revisions SET revision=revision+1 WHERE node=${n} AND server=${s} AND revision=${revision}`).changes!==1)throw new NodeError(409,'ACCESS_CHANGED')
        if(!p.viewServer)tx.run(sql`DELETE FROM remote_access_grants WHERE node=${n} AND server=${s} AND user=${u}`)
        else tx.run(sql`INSERT INTO remote_access_grants VALUES(${n},${s},${u},${JSON.stringify(p)}) ON CONFLICT(node,server,user) DO UPDATE SET permissions=excluded.permissions`)
        tx.insert(auditEvents).values({actorUserId:req.principal!.userId,subjectUserId:u,action:'node.access.updated:'+n+':'+s,outcome:'success',occurredAt:new Date().toISOString()}).run()
      })
      res.header('cache-control','no-store');return get(n,s)
    })
  }
}

export function remoteOperation(command:{type:string;action?:string}):OperationId|'admin' {
 switch(command.type){case 'start':return 'process.start';case 'stop':return 'process.stop';case 'restart':return 'process.restart';case 'minecraft':return 'console.send';case 'player':return operationForPlayer(command.action);default:return 'admin'}
}
