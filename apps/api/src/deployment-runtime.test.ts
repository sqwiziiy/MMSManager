import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { assertPanelActivation } from './deployment-preflight.js'
import { ServerRegistry } from './servers/registry.js'
import { ServerProcessManager } from './servers/processes.js'
import { ServerRemovalService } from './servers/removals.js'
import { getPanelMode } from './config.js'
import { AuthService } from './auth/service.js'
import { AvatarStore } from './auth/avatar-store.js'
import { openDatabase } from './db/client.js'
import { createApiApp } from './routes.js'
import { recordStructuredServerEvent } from './servers/history.js'

describe('node-first panel', () => {
  it('only enables legacy execution when named explicitly; misspellings fail closed', () => {
    expect(getPanelMode({} as NodeJS.ProcessEnv)).toBe('controller')
    expect(getPanelMode({MMSMANAGER_PANEL_MODE:'controller'} as NodeJS.ProcessEnv)).toBe('controller')
    expect(getPanelMode({MMSMANAGER_PANEL_MODE:'legacy-local'} as NodeJS.ProcessEnv)).toBe('legacy-local')
    for (const value of ['', 'local', 'auto', ' controller']) {
      expect(() => getPanelMode({MMSMANAGER_PANEL_MODE:value} as NodeJS.ProcessEnv)).toThrow('MMSMANAGER_PANEL_MODE')
    }
  })

  it('serves authenticated inventory without registering a single local game/Java handler, even for an administrator', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mms-controller-'))
    const db = await openDatabase({path:join(dir,'panel.sqlite')})
    const auth = new AuthService(db.native,dir), avatars = new AvatarStore(dir)
    const webOrigin = 'https://controller.example.test'
    const base = {host:'controller.example.test',origin:webOrigin}
    let app: Awaited<ReturnType<typeof createApiApp>> | undefined
    try {
      await auth.prepare(); await avatars.prepare()
      // No Java registry, game registry, process manager, host sampler, or import roots are provided.
      app = await createApiApp({db:db.db,auth,avatars,timeZone:'UTC',webOrigin,installFetch:async(url)=>{
        expect(String(url)).toBe('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json')
        return Response.json({versions:[{id:'1.21.4',type:'release'}]})
      }})
      expect((await app.inject({url:'/api/v1/deployment',headers:base})).statusCode).toBe(401)
      const password='Synthetic test passphrase 738! good'
      const setup=await app.inject({method:'POST',url:'/api/v1/auth/setup',headers:base,payload:{
        token:(await readFile(auth.bootstrapPath,'utf8')).trim(),username:'tester',displayName:'QA',password,confirmPassword:password}})
      expect(setup.statusCode,setup.body).toBe(201)
      const headers = {...base,cookie:setup.cookies.map(v=>v.name+'='+v.value).join('; '),'x-mms-csrf':setup.cookies.find(v=>v.name==='mmsmanager_csrf')!.value}
      expect((await app.inject({url:'/api/v1/deployment',headers})).json()).toEqual({mode:'controller',localRuntime:false})
      const catalog=await app.inject({url:'/api/v1/admin/server-installs/catalog?software=vanilla',headers})
      expect(catalog.statusCode,catalog.body).toBe(200)
      expect(catalog.json().versions).toEqual(['1.21.4'])
      const ticket = await app.inject({method:'POST',url:'/api/v1/admin/nodes',headers,payload:{name:'same-host node'}})
      expect(ticket.statusCode,ticket.body).toBe(201)
      const nodes=await app.inject({url:'/api/v1/admin/nodes',headers})
      expect(nodes.statusCode).toBe(200)
      expect(nodes.json().nodes.map((v:{id:string})=>v.id)).toEqual([ticket.json().nodeId])
      const id=randomUUID()
      const writes=['/api/v1/admin/server-installs','/api/v1/admin/servers/import','/api/v1/admin/java/probe','/api/v1/admin/java/scan',
        '/api/v1/admin/servers/'+id+'/start','/api/v1/admin/servers/'+id+'/backups']
      for (const url of writes) {
        expect((await app.inject({method:'POST',url,headers,payload:{}})).statusCode, url).toBe(404)
      }
      for(const url of ['/api/v1/admin/servers','/api/v1/servers','/api/v1/admin/servers/'+id+'/delegation/launch','/api/v1/admin/java','/api/v1/machine/current']) {
        expect((await app.inject({url,headers})).statusCode, url).toBe(404)
      }
      expect(db.native.prepare('SELECT count(*) n FROM local_servers').get()).toEqual({n:0})
      const entries=await readdir(dir)
      for(const gameDirectory of ['servers','backups','world-trash','server-imports']) expect(entries).not.toContain(gameDirectory)
    } finally { try { await app?.close() } finally { db.native.close(); await rm(dir,{recursive:true,force:true}) } }
  })
  it('keeps handed-off local history in a read-only admin archive; an old Member grant never opens it', async () => {
    const dir=await mkdtemp(join(tmpdir(),'mms-controller-history-'))
    const db=await openDatabase({path:join(dir,'panel.sqlite')})
    const auth=new AuthService(db.native,dir), avatars=new AvatarStore(dir)
    const webOrigin='https://controller.example.test',host='controller.example.test'
    const server=randomUUID(), retained=randomUUID(), node=randomUUID(), name='Archived QA Server', at='2026-01-02T10:00:00.000Z'
    const password='Synthetic test password number 834!',changed=password+' changed'
    let app: Awaited<ReturnType<typeof createApiApp>> | undefined
    try {
      await auth.prepare();await avatars.prepare()
      const a=await auth.bootstrap({token:(await readFile(auth.bootstrapPath,'utf8')).trim(),username:'tester',displayName:'QA',password})
      const admin=auth.authenticate(a.sessionToken)!
      await auth.createUser(admin,{username:'member',displayName:'Member',role:'member',password})
      const m=await auth.login('member',password),member=auth.authenticate(m.sessionToken)!
      const updated=await auth.changePassword(member,password,changed)
      expect(updated).not.toBeNull()
      db.native.prepare("INSERT INTO agent_nodes(id,name) VALUES(?,'Destination node')").run(node)
      db.native.prepare(`INSERT INTO local_servers(id,name,directory,source,software,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_at,updated_at,removed_at)
        VALUES(?,?,?,'imported','vanilla',512,1024,'accepted',0,'[]',?,?,?)`).run(server,name,join(dir,'never-open-this-archived-path'),at,at,null)
      db.native.prepare(`INSERT INTO local_servers(id,name,directory,source,software,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_at,updated_at,removed_at)
        VALUES(?,'Retained QA server',?,'imported','vanilla',512,1024,'accepted',0,'[]',?,?,?)`).run(retained,join(dir,'retained-world'),at,at,at)
      db.native.exec('CREATE TABLE node_first_local_handoff_v1(server_id TEXT PRIMARY KEY, destination_node TEXT NOT NULL, snapshot_digest TEXT NOT NULL, completed_at TEXT NOT NULL)')
      db.native.prepare('INSERT INTO node_first_local_handoff_v1 VALUES(?,?,?,?)').run(server,node,'a'.repeat(64),at)
      db.native.prepare('INSERT INTO node_first_local_handoff_v1 VALUES(?,?,?,?)').run(retained,node,'a'.repeat(64),at)
      recordStructuredServerEvent(db.db,{serverId:server,occurredAt:at,category:'server',eventType:'server_ready',description:'Original observation',confidence:'high',source:'owned-log'},()=>Date.parse(at))
      db.native.prepare('INSERT INTO server_access_grants(server_id,user_id,view_server,view_logs,view_players,view_backups,created_at,updated_at) VALUES(?,?,1,1,1,1,?,?)').run(server,member.userId,at,at)
      db.native.prepare(`INSERT INTO local_server_events(server_id,action,outcome,occurred_at,detail) VALUES(?,'server-backup-created','failure',?,'{}')`).run(server,at)
      app=await createApiApp({db:db.db,auth,avatars,webOrigin,timeZone:'UTC'})
      const headers=(token:string)=>({host,origin:webOrigin,cookie:'mmsmanager_session='+token})
      const list='/api/v1/admin/legacy-archive/servers'
      const day='/api/v1/admin/server-history/day?scope='+server+'&date=2026-01-02'
      const calendar='/api/v1/admin/server-history/calendar?scope='+server+'&year=2026&month=1'
      const qa=await app.inject({url:list,headers:headers(a.sessionToken)})
      expect(qa.statusCode,qa.body).toBe(200)
      expect(qa.json()).toEqual({servers:[{id:server,name},{id:retained,name:'Retained QA server'}],nextOffset:null})
      const first=await app.inject({url:list+'?limit=1',headers:headers(a.sessionToken)})
      expect(first.json()).toEqual({servers:[{id:server,name}],nextOffset:1})
      const kept=await app.inject({url:'/api/v1/admin/server-history/day?scope='+retained+'&date=2026-01-02',headers:headers(a.sessionToken)})
      expect(kept.json().day.scope).toBe(retained)
      const records=await app.inject({url:day,headers:headers(a.sessionToken)})
      expect(records.json().day.events.map((v:{description:string})=>v.description)).toContain('Original observation')
      expect((await app.inject({url:calendar,headers:headers(a.sessionToken)})).json().calendar.scope).toBe(server)
      expect((await app.inject({url:day,headers:headers(a.sessionToken)})).json().day.scope).toBe(server)
      const memberHeaders=headers(updated!.sessionToken)
      for(const url of [list,calendar,day]) expect((await app.inject({url,headers:memberHeaders})).statusCode,url).toBe(403)
      expect((await app.inject({url:'/api/v1/activity?serverId='+server,headers:memberHeaders})).statusCode).toBe(404)
      for(const url of ['/api/v1/activity','/api/v1/notifications']) {
        const response=await app.inject({url,headers:memberHeaders})
        expect(response.statusCode).toBe(200)
        expect(response.body).not.toContain(name);expect(response.body).not.toContain(server)
      }
      const wrong=await app.inject({url:'/api/v1/admin/server-history/day?scope='+node+'&date=2026-01-02',headers:headers(a.sessionToken)})
      expect(wrong.statusCode).toBe(404)
      expect((await app.inject({url:list,method:'DELETE',headers:headers(a.sessionToken)})).statusCode).toBe(404)
      const writeHeaders={...headers(a.sessionToken),cookie:'mmsmanager_session='+a.sessionToken+'; mmsmanager_csrf='+a.csrfToken,'x-mms-csrf':a.csrfToken}
      const revoke=await app.inject({method:'POST',url:'/api/v1/admin/nodes/'+node+'/revoke',headers:writeHeaders,payload:{}})
      expect(revoke.statusCode,revoke.body).toBe(200)
      const deletion=await app.inject({method:'DELETE',url:'/api/v1/admin/nodes/'+node,headers:writeHeaders})
      expect(deletion.statusCode,deletion.body).toBe(409)
      expect(deletion.json().error.code).toBe('NODE_ARCHIVE_REFERENCE')
      expect(db.native.prepare('SELECT revoked,public_key FROM agent_nodes WHERE id=?').get(node)).toEqual({revoked:1,public_key:null})
      await app.close()
      app=await createApiApp({db:db.db,auth,avatars,webOrigin,timeZone:'UTC'})
      const afterRestart=await app.inject({url:list,headers:headers(a.sessionToken)})
      expect(afterRestart.json()).toEqual(qa.json())

    } finally {try {await app?.close()}finally{db.native.close();await rm(dir,{recursive:true,force:true})}}
  })

})

describe('upgrade with a historical Local tombstone', () => {
  it('accepts an actual completed permanent removal, retaining history and the pre-existing agent', async () => {
    const dir=await mkdtemp(join(tmpdir(),'mms-retired-'))
    const db=await openDatabase({path:join(dir,'panel.sqlite')})
    const reg=new ServerRegistry(db.db,dir,{MMSMANAGER_SERVER_ROOT:join(dir,'games')})
    const processes=new ServerProcessManager(db.db,reg)
    const removals=new ServerRemovalService(db.db,reg,processes)
    const auth=new AuthService(db.native,dir), avatars=new AvatarStore(dir)
    let app: Awaited<ReturnType<typeof createApiApp>> | undefined
    try {
      await auth.prepare(); await avatars.prepare(); await reg.prepare(); await processes.prepare(); await removals.prepare()
      const a=await auth.bootstrap({token:(await readFile(auth.bootstrapPath,'utf8')).trim(),username:'tester',displayName:'QA',password:'Disposable test passphrase 12345!'})
      const user=auth.authenticate(a.sessionToken)!, id=randomUUID(), node=randomUUID(), at=new Date().toISOString()
      const name='Same display name', path=join(reg.managedRoot,'disposable')
      await mkdir(path); await writeFile(join(path,'level.dat'),'disposable QA file')
      const remote=JSON.stringify([{id:randomUUID(),name,software:'vanilla',version:'1.21.4',port:25565,managed:true,state:'stopped',generation:null,lastExitCode:0}])
      db.native.prepare("INSERT INTO agent_nodes(id,name,servers_json) VALUES(?,'QA node',?)").run(node,remote)
      db.native.prepare(`INSERT INTO local_servers(id,name,directory,source,software,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_at,updated_at)
        VALUES(?,?,?,'created','vanilla',512,1024,'accepted',1,'[]',?,?)`).run(id,name,path,at,at)
      expect(await removals.remove(id,'permanent',name,user.userId)).toMatchObject({state:'purged',serverId:id})
      expect(await removals.listUnregistered()).toEqual([])
      await expect(lstat(path)).rejects.toMatchObject({code:'ENOENT'})
      const rows=()=>['local_servers','local_server_removal_operations','local_server_events','agent_nodes']
        .map(t=>db.native.prepare('SELECT * FROM '+t).all())
      const snapshot=rows()
      // Same read-only check as the installer and the pre-migration API entrypoint.
      const probe=new Database(db.path,{readonly:true,fileMustExist:true})
      try { probe.pragma('trusted_schema=OFF'); probe.pragma('query_only=ON'); assertPanelActivation(probe,'controller') } finally {probe.close()}
      app=await createApiApp({db:db.db,auth,avatars,webOrigin:'https://controller.example.test',timeZone:'UTC'})
      const headers={host:'controller.example.test',origin:'https://controller.example.test',cookie:'mmsmanager_session='+a.sessionToken}
      expect((await app.inject({url:'/api/v1/deployment',headers})).json()).toEqual({mode:'controller',localRuntime:false})
      expect((await app.inject({url:'/api/v1/admin/servers',headers})).statusCode).toBe(404)
      expect(rows()).toEqual(snapshot)
      expect(db.native.prepare('SELECT servers_json FROM agent_nodes WHERE id=?').pluck().get(node)).toBe(remote)
      expect(db.native.prepare("SELECT count(*) FROM sqlite_master WHERE name='node_first_local_handoff_v1'").pluck().get()).toBe(0)
    } finally {
      try {await app?.close(); await processes.shutdown()} finally {db.native.close(); await rm(dir,{recursive:true,force:true})}
    }
  })
})
