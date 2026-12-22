import Fastify,{type FastifyRequest,type FastifyInstance} from 'fastify'
import {randomUUID} from 'node:crypto'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {openDatabase} from '../db/client.js'
import {RemoteAccess,remoteCommandPermission} from './access.js'
import {NodeError} from './store.js'

describe('node-scoped member delegations',()=>{
  let opened:Awaited<ReturnType<typeof openDatabase>>,app:FastifyInstance,access:RemoteAccess
  const n=randomUUID(),other=randomUUID(),s=randomUUID(),admin=randomUUID(),member=randomUUID()
  const at=new Date().toISOString()
  const rq=(userId:string)=>({principal:{userId,tokenHash:userId,role:userId===admin?'administrator':'member'}} as FastifyRequest)
  beforeEach(async()=>{
    opened=await openDatabase({path:':memory:'})
    for(const node of [n,other])opened.native.prepare('INSERT INTO agent_nodes(id,name) VALUES(?,?)').run(node,node)
    for(const [u,role] of [[admin,'administrator'],[member,'member']]){
      opened.native.prepare('INSERT INTO users (id,username,username_key,display_name,role,password_hash,created_at,updated_at,password_changed_at) VALUES(?,?,?,?,?,?,?,?,?)').run(u,u,u,u,role,'!',at,at,at)
      opened.native.prepare('INSERT INTO sessions(token_hash,csrf_hash,user_id,created_at,expires_at,last_seen_at) VALUES(?,?,?,?,?,?)').run(u,u,u,at,new Date(Date.now()+3600000).toISOString(),at)
    }
    access=new RemoteAccess(opened.db,(node,server)=>(node===n||node===other)&&server===s)
    app=Fastify();app.setErrorHandler((e,_,response)=>response.code(e instanceof NodeError?e.status:500).send({code:(e as NodeError).code}))
    const guard=async(request:FastifyRequest)=>{request.principal=rq(admin).principal}
    access.register(app,'/:nodeId/:serverId',guard,guard)
  })
  afterEach(async()=>{await app.close();opened.native.close()})
  const put=(permissions:ReturnType<RemoteAccess['permissions']>,revision:number)=>app.inject({method:'PUT',url:'/'+n+'/'+s+'/access',payload:{userId:member,permissions,revision}})
  it('does not widen basic visibility across capabilities or equal server IDs on different nodes',async()=>{
    const r=rq(member),blank=access.permissions(r,n,s)
    expect(Object.values(blank).some(Boolean)).toBe(false)
    expect((await put({...blank,viewServer:true,viewLogs:true},0)).statusCode).toBe(200)
    expect(access.permissions(r,n,s)).toMatchObject({viewLogs:true,sendConsoleCommands:false,manageFiles:false,manageMods:false,viewStatistics:false})
    expect(()=>access.require(r,other,s,'viewLogs')).toThrow('REMOTE_SERVER_NOT_FOUND')
    expect((await put({...blank,viewServer:true,sendConsoleCommands:true},1)).statusCode).toBe(400)
  })
  it('does not equate typed moderation with granting game operator privileges', async () => {
    const memberPrincipal=rq(member)
    expect((await put({...access.permissions(memberPrincipal,n,s),viewServer:true,viewPlayers:true,moderatePlayers:true},0)).statusCode).toBe(200)
    expect(()=>access.require(memberPrincipal,n,s,remoteCommandPermission({type:'player',action:'kick'}))).not.toThrow()
    for(const action of ['op','deop']) {
      expect(()=>access.require(memberPrincipal,n,s,remoteCommandPermission({type:'player',action}))).toThrow('SERVER_PERMISSION_REQUIRED')
      expect(()=>access.require(rq(admin),n,s,remoteCommandPermission({type:'player',action}))).not.toThrow()
    }
  })
  it('rejects a stale grant change and invalidates the next stream chunk on revocation',async()=>{
    const r=rq(member),blank=access.permissions(r,n,s)
    expect((await put({...blank,viewServer:true,viewFiles:true},0)).statusCode).toBe(200)
    access.require(r,n,s,'viewFiles')
    expect((await put(blank,0)).statusCode).toBe(409)
    expect((await put(blank,1)).statusCode).toBe(200)
    expect(()=>access.require(r,n,s,'viewFiles')).toThrow('REMOTE_SERVER_NOT_FOUND')
  })
  it('detaching immediately fences access even if the transport never acknowledges it',async()=>{
    const r=rq(member),blank=access.permissions(r,n,s),g={...blank,viewServer:true,viewBackups:true,downloadBackups:true}
    expect((await put(g,0)).statusCode).toBe(200)
    const detach=randomUUID();access.issue(n,s,admin,detach,'token-one');access.admit(n,s,admin,detach,'token-one','serverUnregister')
    expect(()=>access.require(r,n,s,'downloadBackups')).toThrow('REMOTE_SERVER_NOT_FOUND')
    expect((await put(g,2)).statusCode).toBe(409)
    const restore=randomUUID();access.issue(n,s,admin,restore,'token-two');access.admit(n,s,admin,restore,'token-two','serverRestore')
    access.observe(n,s,restore,'serverRestore','succeeded')
    expect(()=>access.require(r,n,s,'downloadBackups')).toThrow('REMOTE_SERVER_NOT_FOUND')
    expect((await put(g,3)).statusCode).toBe(200)
    expect(()=>access.admit(n,s,admin,detach,'token-one','serverUnregister')).toThrow('LIFECYCLE_TICKET_SPENT_CHECK_RECEIPT')
    expect(access.permissions(r,n,s).downloadBackups).toBe(true)
  })
  it('denies a stream after session logout, even for an administrator',()=>{
    access.require(rq(admin),n,s,'viewLogs')
    opened.native.prepare('UPDATE sessions SET revoked_at=? WHERE token_hash=?').run(at,admin)
    expect(()=>access.require(rq(admin),n,s,'viewLogs')).toThrow('ACCESS_REVOKED')
  })
})
