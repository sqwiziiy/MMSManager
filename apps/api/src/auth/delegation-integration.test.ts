import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import Fastify,{type FastifyInstance,type FastifyRequest} from 'fastify'
import {randomUUID} from 'node:crypto'
import {mkdtemp,mkdir,readFile,writeFile,rename,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openDatabase} from '../db/client.js'
import {localServers,localServerRuntime,users} from '../db/schema.js'
import {NodeError} from '../nodes/store.js'
import {RemoteAccess} from '../nodes/access.js'
import {reconcileOperationInventory,allOperations,registerDelegation,userOperations,retainedPermit,legacyState} from './delegation.js'
import {OPERATION_CATALOG,OPERATION_PROFILES,type OperationId} from '@mmsmanager/shared'
import {ServerProcessManager} from '../servers/processes.js'
import {ServerRegistry} from '../servers/registry.js'
import {ServerBackupService} from '../servers/backups.js'
import {ServerRemovalService} from '../servers/removals.js'
import {decideScopedFileAccess,type FileAccessContext} from './file-access.js'

describe('operation grants and server identity',{timeout:30000},()=>{
 let db:Awaited<ReturnType<typeof openDatabase>>,app:FastifyInstance,base:string,dir:string
 let member:string,admin:string,server:string,node:string,other:string
 let local:ServerRemovalService,game:string
 beforeEach(async()=>{
  dir=await mkdtemp(join(tmpdir(),'mms-delegation-'));db=await openDatabase({path:join(dir,'fixture.sqlite')})
  const at=new Date().toISOString();member=randomUUID();admin=randomUUID();server=randomUUID();node=randomUUID();other=randomUUID()
  for(const [id,role] of [[member,'member'],[admin,'administrator']] as const){
   db.db.insert(users).values({id,username:id,usernameKey:id,displayName:id,passwordHash:'!',role,enabled:true,createdAt:at,updatedAt:at,passwordChangedAt:at}).run()
   db.native.prepare('INSERT INTO sessions(token_hash,csrf_hash,user_id,created_at,expires_at,last_seen_at) VALUES(?,?,?,?,?,?)').run(id,id,id,at,new Date(Date.now()+3600000).toISOString(),at)
  }
  for(const id of [node,other])db.native.prepare('INSERT INTO agent_nodes(id,name) VALUES(?,?)').run(id,id)
  const registry=new ServerRegistry(db.db,dir,{MMSMANAGER_SERVER_ROOT:join(dir,'servers')});await registry.prepare()
  const proc=new ServerProcessManager(db.db,registry);await proc.prepare()
  const backups=new ServerBackupService(db.db,registry,proc);await backups.prepare()
  local=new ServerRemovalService(db.db,registry,proc,Date.now,backups);await local.prepare()
  game=join(registry.managedRoot,'fixture');await mkdir(join(game,'world'),{recursive:true});await writeFile(join(game,'world','level.dat'),'disposable-world');await writeFile(join(game,'server.properties'),'level-name=world\n')
  db.db.insert(localServers).values({id:server,name:'Fixture',source:'created',managed:true,eula:'accepted',directory:game,software:'vanilla',version:'1.21.4',minMemoryMb:512,maxMemoryMb:1024,worldFolders:'["world"]',createdBy:admin,createdAt:at,updatedAt:at}).run()
  db.db.insert(localServerRuntime).values({serverId:server,status:'stopped',updatedAt:at}).run()
  app=Fastify();app.setErrorHandler((e,_,reply)=>reply.code(e instanceof NodeError?e.status:500).send({code:(e as NodeError).code}))
  const identify=async(req:FastifyRequest)=>{const u=req.headers['x-test-user']==='admin'?admin:member;req.principal={userId:u,tokenHash:u,role:u===admin?'administrator':'member'} as NonNullable<FastifyRequest['principal']>}
  const isAdmin=async(req:FastifyRequest)=>{await identify(req);if(req.principal!.role!=='administrator')throw new NodeError(403,'FORBIDDEN')}
  registerDelegation(app,db.db,'/local/:serverId','local',isAdmin,isAdmin,identify,identify,()=>[...allOperations])
  registerDelegation(app,db.db,'/remote/:nodeId/:serverId',undefined,isAdmin,isAdmin,identify,identify,()=>[...allOperations]);base='/local/'+server
 })
 afterEach(async()=>{await app.close();db.native.close();await rm(dir,{recursive:true,force:true})})
 const put=(permissions:OperationId[],revision=0,trusted=false,confirmRisk=false,url=base)=>app.inject({method:'PUT',url,headers:{'x-test-user':'admin'},payload:{userId:member,revision,permissions,trusted,confirmRisk}})
 it('keeps risky actions out of every preset and does not migrate ineffective stored flags',()=>{
  const risky=OPERATION_CATALOG.filter(v=>v.risk==='trusted').map(v=>v.id)
  for(const preset of Object.values(OPERATION_PROFILES))expect(preset.some((v:OperationId)=>risky.includes(v))).toBe(false)
  const perms={viewServer:true,moderatePlayers:true,sendConsoleCommands:true,controlLifecycle:true,manageMods:true,manageFiles:true}
  expect(legacyState(perms,false).permissions).not.toContain('files.edit')
  expect(legacyState(perms,false).permissions).toContain('players.op')
  expect(legacyState(perms,true).permissions).not.toContain('players.op')
  expect(legacyState(perms,false).permissions).not.toContain('console.send')
 })
 it('requires explicit trust and rejects concurrent stale revisions or scoped writes by a Member',async()=>{
  expect((await put(['server.view','console.send'])).statusCode).toBe(400)
  expect((await put(['server.view','console.send'],0,true,false)).statusCode).toBe(400)
  expect((await put(['server.view','console.send'],0,true,true)).statusCode).toBe(200)
  expect((await put([],0)).statusCode).toBe(409)
  expect((await app.inject({method:'PUT',url:base,payload:{}})).statusCode).toBe(403)
  expect((await app.inject(base+'/self')).json().permissions).toEqual(['console.send','server.view'])
  expect((await put([],1)).statusCode).toBe(200)
  expect((await app.inject(base+'/self')).statusCode).toBe(404)
 })
 it('keeps schedule proposals inert, validates the action and removes outstanding proposals with the grant',async()=>{
  expect((await put(['server.view','schedule.create','process.start'])).statusCode).toBe(200)
  const post=(op:string)=>app.inject({method:'POST',url:base+'/schedule-proposals',payload:{action:'create',operation:op,description:'Start on weekdays at 09:00'}})
  expect((await post('backups.create')).statusCode).toBe(403)
  expect((await post('process.start')).statusCode).toBe(201)
  expect((await app.inject(base+'/schedule-proposals')).json().proposals).toHaveLength(1)
  expect((await put([],1)).statusCode).toBe(200)
  expect(db.native.prepare('SELECT count(*) AS n FROM schedule_proposals').get()).toEqual({n:0})
 })
 it('applies remote decisions to the full node/server/user identity and fences immediately',async()=>{
  const remote='/remote/'+node+'/'+server
  expect((await put(['server.view','players.view','players.kick'],0,false,false,remote)).statusCode).toBe(200)
  const access=new RemoteAccess(db.db,()=>true),q={principal:{userId:member,role:'member',tokenHash:member}} as FastifyRequest
  expect(()=>access.requireOperation(q,node,server,'players.kick')).not.toThrow()
  expect(()=>access.requireOperation(q,node,server,'players.op')).toThrow()
  expect(()=>access.requireOperation(q,other,server,'players.kick')).toThrow()
  expect(userOperations(db.db,'local',server,member).permissions).toEqual([])
  access.suspend(node,server,randomUUID(),'serverDelete')
  expect(()=>access.requireOperation(q,node,server,'players.kick')).toThrow()
  expect((await put(['server.view'],1,false,false,remote)).statusCode).not.toBe(200)
 })
 it('retires explicit grants even without a legacy grant when the authoritative inventory removes an instance',async()=>{
  const remote='/remote/'+node+'/'+server,inventory=JSON.stringify([{id:server,generation:'current'}])
  reconcileOperationInventory(db.db,node,inventory)
  expect((await put(['server.view','process.start'],0,false,false,remote)).statusCode).toBe(200)
  reconcileOperationInventory(db.db,node,inventory)
  expect(userOperations(db.db,node,server,member).permissions).toContain('process.start')
  reconcileOperationInventory(db.db,node,'[]')
  reconcileOperationInventory(db.db,node,inventory)
  expect(userOperations(db.db,node,server,member).permissions).toEqual([])
  expect((await put(['server.view'],1,false,false,remote)).statusCode).toBe(409)
 })
 it('fences normal grants and filesystem identity across Local unregister and verified restore',async()=>{
  expect((await put(['server.view','registration.unregister','registration.restore'],0,true,true)).statusCode).toBe(200)
  await local.remove(server,'unregister','Fixture',member)
  expect(userOperations(db.db,'local',server,member).permissions).toEqual([])
  expect(retainedPermit(db.db,'local',server,member)).toBeTruthy()
  await rename(game,game+'-original');await mkdir(game)
  await expect(local.restoreUnregistered(server,member)).rejects.toMatchObject({code:'RETAINED_INSTANCE_CHANGED'})
  await rm(game,{recursive:true});await rename(game+'-original',game)
  await local.restoreUnregistered(server,member)
  expect(await readFile(join(game,'world','level.dat'),'utf8')).toBe('disposable-world')
  expect(retainedPermit(db.db,'local',server,member)).toBeUndefined()
  expect(userOperations(db.db,'local',server,member).permissions).toEqual([])
 })
 it('creates a verified, independently retained system backup before permanent deletion',async()=>{
  expect((await put(['server.view','server.delete'],0,true,true)).statusCode).toBe(200)
  await expect(local.remove(server,'permanent','wrong',member)).rejects.toThrow()
  expect(await readFile(join(game,'world','level.dat'),'utf8')).toBe('disposable-world')
  const result=await local.remove(server,'permanent','Fixture',member)
  expect(result.state).toBe('purged')
  const intent=db.native.prepare("SELECT detail FROM local_server_events WHERE server_id=? AND action='server-delegated-delete-intent'").get(server) as {detail:string}
  expect(JSON.parse(intent.detail).backup).toMatch(/^[a-f0-9-]{36}$/)
  expect(userOperations(db.db,'local',server,member).permissions).toEqual([])
 })
 it('keeps protected file families unavailable, even with trusted expanded paths',()=>{
  const ctx:FileAccessContext={enabled:true,actor:'member',worlds:new Set(['custom-world']),operations:new Set(),rules:[],delegated:new Set<OperationId>(['files.view','files.edit','files.fullScope'])}
  expect(decideScopedFileAccess(ctx,['manuals','rules.txt'],'edit').allowed).toBe(true)
  for(const p of [['.mmsmanager','data'],['custom-world','notes.txt'],['plugins','extension.jar'],['server.properties'],['secrets.txt']])expect(decideScopedFileAccess(ctx,p,'edit').allowed).toBe(false)
 })
})
