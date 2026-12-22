import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { OPERATION_CATALOG, operationPrerequisites, type OperationId } from '@mmsmanager/shared'
import { z } from '@mmsmanager/shared/file-link'
import type { AppDatabase } from '../db/client.js'
import { users, auditEvents } from '../db/schema.js'
import { NodeError } from '../nodes/store.js'
import { SESSION_IDLE_MS } from './service.js'

const ids=OPERATION_CATALOG.map(x=>x.id)
const risks=new Set(OPERATION_CATALOG.filter(x=>x.risk==='trusted').map(x=>x.id))
type Gate=(req:FastifyRequest,res:FastifyReply)=>Promise<void>
type State={permissions:OperationId[]; trusted:boolean}
export const allOperations:readonly OperationId[]=ids
const capabilityMap:Record<string,OperationId[]>={
 viewServer:['server.view'],viewStatistics:['statistics.view'],startServer:['process.start'],stopServer:['process.stop'],restartServer:['process.restart'],
 viewLogs:['console.read','logs.view'],moderatePlayers:['players.kick','players.ban','players.unban','players.whitelist'],viewPlayers:['players.view'],
 viewFiles:['files.view','files.download'],viewSettings:['properties.view'],manageSettings:['properties.edit'],viewMods:['extensions.view'],
 viewWorlds:['worlds.view'],viewBackups:['backups.view'],createBackups:['backups.create'],downloadBackups:['backups.download'],viewAutomation:['schedule.view'],
}
export function legacyState(record:Record<string,unknown>,remote:boolean):State {
 const allowed=new Set<OperationId>()
 for(const [key,operations] of Object.entries(capabilityMap))if(record[key]===true)for(const id of operations)allowed.add(id)
 if(remote&&record['viewLogs']===true)allowed.add('logs.download')
 if(remote&&record['manageWorlds']===true)for(const id of ['worlds.manage','worlds.trash','worlds.restore','worlds.purge'] as const)allowed.add(id)
 if(remote&&record['manageFiles']===true)allowed.add('files.edit')
 if(!remote&&record['viewServer']===true)allowed.add('statistics.view')
 if(!remote&&record['moderatePlayers']===true){allowed.add('players.op');allowed.add('players.deop')}
 return {permissions:allowed.has('server.view')?[...allowed]:[],trusted:false}
}
export function projectLegacy<T extends Record<string,boolean>>(base:T,state:State):T{
 const has=(p:OperationId)=>state.permissions.includes(p)
 const result:Record<string,boolean>={...base}
 for(const k of Object.keys(result))result[k]=(capabilityMap[k]??[]).some(has)
 result['manageFiles']=has('files.edit'); result['sendConsoleCommands']=has('console.send');result['manageMods']=has('extensions.upload')
 result['moderatePlayers']=['players.kick','players.ban','players.unban','players.whitelist','players.op','players.deop'].some(k=>has(k as OperationId))
 if('manageWorlds' in base)result['manageWorlds']=has('worlds.manage')
 if('manageAutomation' in base)result['manageAutomation']=false
 for(const [edit,view] of [['manageMods','viewMods'],['moderatePlayers','viewPlayers'],['manageFiles','viewFiles'],['manageSettings','viewSettings'],['createBackups','viewBackups']] as const)if(!result[view])result[edit]=false
 return result as T
}
const available=new WeakMap<object,boolean>()
export function delegationAvailable(db:AppDatabase){let exists=available.get(db);if(exists===undefined){exists=!!db.get(sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='server_delegation'`);available.set(db,exists)}return exists}
export function explicitState(db:AppDatabase,n:string,s:string,u:string):State|undefined{
 if(!delegationAvailable(db))return undefined
 const row=db.get<{permissions:string;trusted:number}>(sql`SELECT permissions,trusted FROM server_delegation WHERE node=${n} AND server=${s} AND user=${u}`)
 return row?{permissions:JSON.parse(row.permissions) as OperationId[],trusted:row.trusted===1}:undefined
}
export function localLegacy(db:AppDatabase,s:string,u:string){
 const row=db.get<Record<string,unknown>>(sql`SELECT * FROM server_access_grants WHERE user_id=${u} AND server_id=${s}`)??{}
 return Object.fromEntries(Object.entries(row).map(([k,v])=>[k.replace(/_([a-z])/g,(_,c:string)=>c.toUpperCase()),v===1]))
}
export function userOperations(db:AppDatabase,n:string,s:string,u:string):State{
 if(n!=='local'&&db.get(sql`SELECT 1 FROM remote_access_fences WHERE node=${n} AND server=${s}`))return {permissions:[],trusted:false}
 const explicit=explicitState(db,n,s,u)
 if(explicit)return explicit
 if(n==='local')return legacyState(localLegacy(db,s,u),false)
 const row=db.get<{permissions:string}>(sql`SELECT permissions FROM remote_access_grants WHERE node=${n} AND server=${s} AND user=${u}`)
 return legacyState(row?JSON.parse(row.permissions):{},true)
}
// A retained permit is not an active-server grant. It cannot authorize reads, startup, settings or reuse of the ID.
export function retainedPermit(db:AppDatabase,n:string,s:string,u:string){
 if(!delegationAvailable(db))return undefined
 const row=db.get<{epoch:string;identity:string}>(sql`SELECT r.epoch,r.identity FROM retained_delegation r JOIN users u ON u.id=r.user WHERE r.node=${n} AND r.server=${s} AND r.user=${u} AND (r.node='local' OR EXISTS(SELECT 1 FROM agent_nodes a WHERE a.id=r.node AND a.revoked=0)) AND u.enabled=1 AND u.role='member' AND (r.node='local' AND EXISTS(SELECT 1 FROM local_servers l JOIN local_server_removal_operations o ON o.server_id=l.id WHERE l.id=r.server AND l.removed_at IS NOT NULL AND l.registration_discarded_at IS NULL AND o.id=r.epoch AND o.state='unregistered') OR r.node<>'local' AND EXISTS(SELECT 1 FROM remote_access_fences f WHERE f.node=r.node AND f.server=r.server AND f.operation=r.epoch AND f.kind='serverUnregister') AND EXISTS(SELECT 1 FROM remote_inventory i JOIN json_each(i.inventory) j WHERE i.node=r.node AND json_extract(j.value,'$.id')=r.server AND json_extract(j.value,'$.generation')='lifecycle:retained'))`)
 return row
}
export function allowsLocalActor(db:AppDatabase,s:string,u:string,operation:OperationId){
 const account=db.get<{role:string}>(sql`SELECT role FROM users WHERE id=${u} AND enabled=1`)
 return account?.role==='administrator'||(account?.role==='member'&&userOperations(db,'local',s,u).permissions.includes(operation))
}
export function verifySession(db:AppDatabase,req:FastifyRequest,now=Date.now()){
 const p=req.principal
 if(!p)throw new NodeError(401,'UNAUTHORIZED')
 const row=db.get<{role:string}>(sql`SELECT u.role FROM users u JOIN sessions s ON s.user_id=u.id WHERE u.enabled=1 AND u.must_change_password=0 AND u.id=${p.userId} AND s.token_hash=${p.tokenHash} AND s.revoked_at IS NULL AND s.expires_at>${new Date(now).toISOString()} AND s.last_seen_at>=${new Date(now-SESSION_IDLE_MS).toISOString()}`)
 if(!row)throw new NodeError(403,'ACCESS_REVOKED')
 return row.role
}
export function operationForPlayer(action:unknown):OperationId|'admin'{
 switch(action){case 'kick':return 'players.kick';case 'ban':return 'players.ban';case 'pardon':return 'players.unban';case 'op':return 'players.op';case 'deop':return 'players.deop';case 'whitelist-list':case 'whitelist-add':case 'whitelist-remove':return 'players.whitelist';default:return 'admin'}
}
export function bumpDelegation(db:AppDatabase,n:string,s:string){
 if(delegationAvailable(db))db.run(sql`INSERT INTO server_delegation_revision(node,server,revision) VALUES(${n},${s},1) ON CONFLICT(node,server) DO UPDATE SET revision=revision+1`)
}
// Only a complete inventory sent by the authenticated runtime is authoritative. Socket loss,
// heartbeat expiry or temporarily missing telemetry never count as a removed registration.
export function reconcileOperationInventory(db:AppDatabase,node:string,json:string){
 db.transaction(tx=>{
   const prior=tx.get<{inventory:string}>(sql`SELECT inventory FROM remote_inventory WHERE node=${node}`)?.inventory??'[]'
   tx.run(sql`INSERT INTO remote_inventory VALUES(${node},${json}) ON CONFLICT(node) DO UPDATE SET inventory=excluded.inventory`)
   const retired=tx.all<{server:string}>(sql`SELECT DISTINCT server FROM (SELECT server FROM remote_access_grants WHERE node=${node} UNION SELECT server FROM server_delegation WHERE node=${node} UNION SELECT server FROM delegated_transfers WHERE node=${node} UNION SELECT server FROM schedule_proposals WHERE node=${node}) g WHERE NOT EXISTS(SELECT 1 FROM json_each(${json}) j WHERE json_extract(j.value,'$.id')=g.server AND json_extract(j.value,'$.generation') NOT IN ('lifecycle:retained','lifecycle:ambiguous'))`)
   for(const {server} of retired){
     tx.run(sql`DELETE FROM remote_access_grants WHERE node=${node} AND server=${server}`)
     tx.run(sql`DELETE FROM server_delegation WHERE node=${node} AND server=${server}`)
     tx.run(sql`DELETE FROM delegated_transfers WHERE node=${node} AND server=${server}`)
     tx.run(sql`DELETE FROM schedule_proposals WHERE node=${node} AND server=${server}`)
     tx.run(sql`UPDATE remote_access_revisions SET revision=revision+1 WHERE node=${node} AND server=${server}`)
     bumpDelegation(db,node,server)
   }
   tx.run(sql`DELETE FROM retained_delegation WHERE node=${node} AND (NOT EXISTS(SELECT 1 FROM json_each(${json}) j WHERE json_extract(j.value,'$.id')=retained_delegation.server) OR (EXISTS(SELECT 1 FROM json_each(${prior}) i WHERE json_extract(i.value,'$.id')=retained_delegation.server AND json_extract(i.value,'$.generation')='lifecycle:retained') AND NOT EXISTS(SELECT 1 FROM json_each(${json}) j WHERE json_extract(j.value,'$.id')=retained_delegation.server AND json_extract(j.value,'$.generation')='lifecycle:retained')))`)
 })
}
type Support=(node:string,server:string)=>OperationId[]|null
export function registerDelegation(app:FastifyInstance,db:AppDatabase,base:string,fixed:string|undefined,admin:Gate,write:Gate,auth:Gate,memberWrite:Gate,supported:Support,now:()=>number=Date.now){
 function scope(req:FastifyRequest){const p=z.object({nodeId:z.uuid().optional(),serverId:z.uuid()}).passthrough().parse(req.params);const n=fixed??p.nodeId;if(!n)throw new NodeError(400,'INVALID_ID');return {n,s:p.serverId}}
 const revision=(n:string,s:string)=>db.get<{revision:number}>(sql`SELECT revision FROM server_delegation_revision WHERE node=${n} AND server=${s}`)?.revision??0
 const retained=(n:string,s:string)=>db.get(sql`SELECT 1 FROM retained_delegation WHERE node=${n} AND server=${s}`)!==undefined
 const support=(n:string,s:string)=>{if(retained(n,s))return ['server.view','registration.restore'] as OperationId[];const a=supported(n,s);if(n!=='local'&&db.get(sql`SELECT 1 FROM remote_access_fences WHERE node=${n} AND server=${s}`))throw new NodeError(404,'SERVER_NOT_FOUND');if(!a)throw new NodeError(404,'SERVER_NOT_FOUND');return a}
 const stateFor=(n:string,s:string,u:string):State=>retained(n,s)?{permissions:retainedPermit(db,n,s,u)?['server.view','registration.restore']:[],trusted:!!retainedPermit(db,n,s,u)}:userOperations(db,n,s,u)
 const list=(n:string,s:string)=>{const features=support(n,s);return {revision:revision(n,s),supported:features,users:db.select({userId:users.id,username:users.username,displayName:users.displayName,role:users.role,enabled:users.enabled}).from(users).orderBy(users.usernameKey).limit(500).all().map(row=>({...row,...(!row.enabled?{permissions:[],trusted:false}:row.role==='administrator'?{permissions:features,trusted:true}:stateFor(n,s,row.userId))}))}}
 const operationEnum=z.enum(ids as [OperationId,...OperationId[]])
 const schema=z.object({userId:z.uuid(),revision:z.number().int().nonnegative(),permissions:z.array(operationEnum).max(ids.length),trusted:z.boolean(),confirmRisk:z.boolean().optional()}).strict()
 app.get(base,{preHandler:admin},async(req,res)=>{const {n,s}=scope(req);res.header('cache-control','no-store');return list(n,s)})
 app.get(base+'/self',{preHandler:auth},async(req,res)=>{const {n,s}=scope(req);const a=verifySession(db,req,now())==='administrator',features=support(n,s),state=a?{permissions:features,trusted:true}:stateFor(n,s,req.principal!.userId);if(!a&&!state.permissions.includes('server.view'))throw new NodeError(404,'SERVER_NOT_FOUND');res.header('cache-control','no-store');return {administrator:a,...state,permissions:state.permissions.filter(id=>features.includes(id)),supported:features}})
 app.put(base,{preHandler:write,bodyLimit:12288},async(req,res)=>{
  const {n,s}=scope(req),features=support(n,s),parsed=schema.safeParse(req.body);if(!parsed.success)throw new NodeError(400,'INVALID_DELEGATION')
  const v=parsed.data;const next=[...new Set(v.permissions)].sort()
  if(next.length!==v.permissions.length||next.length&&!next.includes('server.view'))throw new NodeError(400,'INVALID_DELEGATION')
  db.transaction(tx=>{
    if(!tx.get(sql`SELECT 1 FROM users WHERE id=${v.userId} AND enabled=1 AND role='member'`))throw new NodeError(400,'ACCESS_USER_NOT_FOUND')
    const old=stateFor(n,s,v.userId),isRetained=retained(n,s)
    if(isRetained&&next.some(k=>!old.permissions.includes(k)))throw new NodeError(409,'RETAINED_GRANTS_REVOKE_ONLY')
    if(next.some(k=>(operationPrerequisites[k]??[]).some(dep=>!next.includes(dep)&&(!old.permissions.includes(k)||old.permissions.includes(dep)))))throw new NodeError(400,'EXPLICIT_PREREQUISITE_REQUIRED')
    if(next.some(k=>!features.includes(k)&&!old.permissions.includes(k)))throw new NodeError(409,'PROVIDER_UNSUPPORTED')
    // Unmodified pre-upgrade permissions remain valid in precisely their former scope. Never silently acquire trust.
    const risky=next.filter(k=>risks.has(k)),newRisks=risky.filter(k=>!old.permissions.includes(k))
    if((newRisks.length>0&&(!v.trusted||v.confirmRisk!==true))||(v.trusted&&!old.trusted&&v.confirmRisk!==true)||(!v.trusted&&old.trusted&&risky.length))throw new NodeError(400,'TRUSTED_OPERATOR_CONFIRMATION_REQUIRED')
    tx.run(sql`INSERT OR IGNORE INTO server_delegation_revision(node,server,revision) VALUES(${n},${s},0)`)
    if(tx.run(sql`UPDATE server_delegation_revision SET revision=revision+1 WHERE node=${n} AND server=${s} AND revision=${v.revision}`).changes!==1)throw new NodeError(409,'ACCESS_CHANGED')
    if(isRetained){if(!next.includes('registration.restore'))tx.run(sql`DELETE FROM retained_delegation WHERE node=${n} AND server=${s} AND user=${v.userId}`)}
    else tx.run(sql`INSERT INTO server_delegation VALUES(${n},${s},${v.userId},${JSON.stringify(next)},${Number(v.trusted)}) ON CONFLICT(node,server,user) DO UPDATE SET permissions=excluded.permissions,trusted=excluded.trusted`)
    // New policy epoch invalidates outstanding delegation proposals and staged uploads.
    tx.run(sql`DELETE FROM schedule_proposals WHERE node=${n} AND server=${s} AND user=${v.userId}`)
    tx.run(sql`DELETE FROM delegated_transfers WHERE node=${n} AND server=${s} AND user=${v.userId}`)
    tx.insert(auditEvents).values({actorUserId:req.principal!.userId,subjectUserId:v.userId,action:'server.delegation.update:'+n+':'+s,outcome:'success',occurredAt:new Date(now()).toISOString()}).run()
  })
  res.header('cache-control','no-store');return list(n,s)
 })
 const proposal=z.object({action:z.enum(['create','edit','delete']),operation:z.enum(['process.start','process.stop','process.restart','backups.create']),description:z.string().trim().min(1).max(512)}).strict()
 app.get(base+'/schedule-proposals',{preHandler:auth},async(req,res)=>{const {n,s}=scope(req);support(n,s);const a=verifySession(db,req,now())==='administrator',u=req.principal!.userId;if(!a&&!userOperations(db,n,s,u).permissions.some(k=>k.startsWith('schedule.')))throw new NodeError(404,'SERVER_NOT_FOUND');res.header('cache-control','no-store');return {proposals:db.all(sql`SELECT id,user,action,operation,description,created FROM schedule_proposals WHERE node=${n} AND server=${s} ${a?sql``:sql`AND user=${u}`} ORDER BY created DESC LIMIT 50`)}})
 app.post(base+'/schedule-proposals',{preHandler:memberWrite,bodyLimit:4096},async(req,res)=>{const {n,s}=scope(req),features=support(n,s);const v=proposal.safeParse(req.body);if(!v.success)throw new NodeError(400,'INVALID_PROPOSAL');const p=v.data,u=req.principal!.userId,grants=userOperations(db,n,s,u).permissions,op:OperationId=`schedule.${p.action}`;if(!features.includes(op)||!features.includes(p.operation)||verifySession(db,req,now())!=='administrator'&&(!grants.includes('server.view')||!grants.includes(op)||!grants.includes(p.operation)))throw new NodeError(403,'SERVER_PERMISSION_REQUIRED');if(db.get<{count:number}>(sql`SELECT count(*) AS count FROM schedule_proposals WHERE node=${n} AND server=${s}`)!.count>=50)throw new NodeError(409,'PROPOSAL_LIMIT');const id=randomUUID();db.run(sql`INSERT INTO schedule_proposals VALUES(${id},${n},${s},${u},${p.action},${p.operation},${p.description},${now()})`);res.code(201);return {id,status:'pending-administrator-review'}})
 app.delete(base+'/schedule-proposals/:id',{preHandler:write},async(req)=>{const {n,s}=scope(req);support(n,s);const id=z.uuid().parse((req.params as {id:string}).id);if(!db.run(sql`DELETE FROM schedule_proposals WHERE id=${id} AND node=${n} AND server=${s}`).changes)throw new NodeError(404,'PROPOSAL_NOT_FOUND');return {ok:true}})
}
