import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import type { FastifyInstance } from 'fastify'
import { AGENT_PROTOCOL, heartbeatMessage } from '@mmsmanager/shared/agent'
import { fromPanel, proof, type Delivery, type Receipt } from '@mmsmanager/shared/remote'
import { fileProof } from '@mmsmanager/shared/file-link'
import { AuthService } from '../auth/service.js'
import { AvatarStore } from '../auth/avatar-store.js'
import { openDatabase } from '../db/client.js'
import { createApiApp } from '../routes.js'
import { NodeStore } from './store.js'

// Real loopback WSS, real panel routes/session/CSRF, SQLite and signature verification.
// The peer is a deterministic protocol fixture, NOT a Minecraft/JVM acceptance test.
describe('authenticated remote operation delivery across connection loss', () => {
  let certDir: string, ca: Buffer, key: Buffer
  let dir: string, db: Awaited<ReturnType<typeof openDatabase>>, app: FastifyInstance
  let tls: ReturnType<typeof createServer>, origin: string
  let node: string, server: string, generation: string, fingerprint: string
  let headers: Record<string, string>, identity: ReturnType<typeof generateIdentity>
  let sockets: WebSocket[], runs: Delivery[], checks: string[][]
  let run: (ws: WebSocket, d: Delivery) => void
  let receipts: Map<string,Receipt>
  const generateIdentity = () => generateKeyPairSync('ed25519')
  const root = '/api/v1/admin/nodes'
  const state = (id: string) => (db.native.prepare('SELECT status,error FROM remote_commands WHERE id=?').get(id) as {status:string;error:string|null}|undefined)
  const eventually = (fn:()=>boolean) => expect.poll(fn,{timeout:8500,interval:25}).toBe(true)
  beforeAll(async () => {
    certDir = await mkdtemp(join(tmpdir(), 'mms-wss-test-ca-'))
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
      '-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',join(certDir,'k'),'-out',join(certDir,'c')],{stdio:'ignore'})
    ca = await readFile(join(certDir,'c')); key = await readFile(join(certDir,'k'))
  })
  afterAll(async () => { if(certDir) await rm(certDir,{recursive:true,force:true}) })
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(),'mms-wss-receipts-'))
    db = await openDatabase({path:join(dir,'panel.sqlite')})
    sockets=[]; runs=[]; checks=[]; receipts=new Map(); run=()=>{}
    tls=createServer({key,cert:ca,minVersion:'TLSv1.2'})
    tls.listen(0,'127.0.0.1'); await once(tls,'listening')
    const port=(tls.address() as AddressInfo).port
    origin='https://127.0.0.1:'+port
    const auth=new AuthService(db.native,dir), avatars=new AvatarStore(dir)
    await auth.prepare(); await avatars.prepare()
    app=await createApiApp({mode:'controller',db:db.db,auth,avatars,timeZone:'UTC',webOrigin:origin,apiPort:port})
    tls.on('upgrade',(req,sock,head)=>app.server.emit('upgrade',req,sock,head))
    const base={origin,host:'127.0.0.1:'+port}
    const password='local acceptance synthetic 7!987'
    const setup=await app.inject({method:'POST',url:'/api/v1/auth/setup',headers:base,payload:{
      token:(await readFile(auth.bootstrapPath,'utf8')).trim(),username:'tester',displayName:'QA',password,confirmPassword:password}})
    expect(setup.statusCode,setup.body).toBe(201)
    const cookies=setup.cookies
    headers={...base,cookie:cookies.map(v=>v.name+'='+v.value).join('; '),'x-mms-csrf':cookies.find(v=>v.name==='mmsmanager_csrf')!.value}
    const store=new NodeStore(db.db), user=db.native.prepare('SELECT id FROM users WHERE username=?').get('tester') as {id:string}
    const ticket=store.issue(user.id,{name:'test node'}); node=ticket.nodeId; server=randomUUID();generation='running:'+randomUUID()
    identity=generateIdentity()
    const publicKey=identity.publicKey.export({format:'der',type:'spki'}).toString('base64url')
    fingerprint=createHash('sha256').update(publicKey).digest('hex')
    store.enroll({publicKey,nodeId:node,token:ticket.token})
    const data={nodeId:node,nonce:store.challenge(node).nonce,at:Date.now(),protocol:AGENT_PROTOCOL,
      payload:Buffer.from(JSON.stringify({host:{hostname:'qa',os:'Linux',arch:'x64',agentVersion:'0.1.0'},servers:[],inventoryState:'ready'})).toString('base64url')}
    store.heartbeat({...data,signature:sign(null,Buffer.from(heartbeatMessage(data)),identity.privateKey).toString('base64url')})
  })
  afterEach(async()=>{
    for(const ws of sockets)ws.terminate()
    if(app)await app.close()
    if(tls)await new Promise<void>(done=>tls.close(()=>done()))
    db?.native.close()
    if(dir)await rm(dir,{recursive:true,force:true})
  })
  async function connect(){
    let session=''
    const ws=new WebSocket(origin.replace('https:','wss:')+'/api/v1/agent/runtime',{ca,headers:{'x-mms-workspace':'1'}})
    sockets.push(ws)
    const inventory=()=>ws.send(JSON.stringify({type:'inventory',servers:[{id:server,name:'fixture',software:'vanilla',version:'1.21.4',port:25565,managed:true,state:'running',generation,lastExitCode:null}]}))
    ws.on('ping',()=>{if(session&&ws.readyState===WebSocket.OPEN)inventory()})
    ws.on('message', raw=>{
      const m=fromPanel.parse(JSON.parse(raw.toString()))
      if(m.type==='challenge')ws.send(JSON.stringify({type:'auth',nodeId:node,signature:sign(null,Buffer.from(proof(node,m.nonce)),identity.privateKey).toString('base64url')}))
      if(m.type==='ready'){
        session=m.session
        inventory()
      }
      if(m.type==='run'){runs.push(m.delivery);run(ws,m.delivery)}
      if(m.type==='check'){
        checks.push(m.ids)
        for(const id of m.ids)if(receipts.has(id))ws.send(JSON.stringify({type:'receipt',receipt:receipts.get(id)}))
      }
    })
    await eventually(()=>!!session)
    await expect.poll(async()=>(await app.inject({url:root+'/runtime',headers})).json().nodes.find((n:{id:string})=>n.id===node)?.online,{timeout:4000}).toBe(true)
    return {ws,session}
  }
  async function fileSocket(session:string,portPreflight=false) {
    const nonce=Date.now()+':'+randomUUID(), signature=sign(null,Buffer.from(fileProof(node,session,nonce)),identity.privateKey).toString('base64url')
    const ws=new WebSocket(origin.replace('https:','wss:')+'/api/v1/agent/files',{ca,headers:{
      'x-mms-node':node,'x-mms-runtime':session,'x-mms-file-nonce':nonce,'x-mms-file-proof':signature,'x-mms-workspace':'1',...(portPreflight?{'x-mms-port-preflight':'1'}:{})}})
    sockets.push(ws);await once(ws,'open');return ws
  }
  async function submit(id?:string, inputGeneration=generation){
    const t=Date.now().toString(16).padStart(12,'0')
    const key=id??t.slice(0,8)+'-'+t.slice(8)+'-7'+randomUUID().slice(15)
    const res=await app.inject({method:'POST',url:root+'/'+node+'/commands',headers:{...headers,'idempotency-key':key},payload:{type:'minecraft',serverId:server,generation:inputGeneration,command:'list'}})
    return {id:key,res}
  }
  const get=(id:string)=>app.inject({url:root+'/'+node+'/commands/'+id,headers})
  it('checks one numeric game port only on the selected authenticated capable node, never on the controller',async()=>{
    const url=root+'/'+node+'/port-preflight'
    const post=(payload:Record<string,unknown>, h=headers)=>app.inject({method:'POST',url,headers:h,payload})
    for(const input of [{port:1023},{port:65536},{port:1.5},{port:'25565'},{port:25565,host:'localhost'}])
      expect((await post(input)).statusCode).toBe(400)
    expect((await post({port:25565})).statusCode).toBe(503)
    expect((await post({port:25565},{...headers,cookie:''})).statusCode).toBe(401)
    expect((await post({port:25565},{...headers,'x-mms-csrf':''})).statusCode).toBe(403)
    const control=await connect()
    await fileSocket(control.session)
    expect((await post({port:25565})).json().error.code).toBe('NODE_PORT_CHECK_UNSUPPORTED')
    const peer=await fileSocket(control.session,true)
    let calls=0, revoke=false, mismatch=false
    peer.on('message',raw=>{
      const frame=JSON.parse(raw.toString())
      expect(frame).toMatchObject({node,server:node,session:control.session,method:'portPreflight'})
      calls++
      if(revoke)db.native.prepare("UPDATE users SET role='member' WHERE username='tester'").run()
      peer.send(JSON.stringify({id:frame.id,ok:true,value:{port:mismatch?1024:frame.input.port,available:false,reason:'registered'}}))
    })
    expect((await post({port:65535})).json()).toEqual({port:65535,available:false,reason:'registered'})
    expect(calls).toBe(1)
    mismatch=true
    expect((await post({port:25565})).statusCode).toBe(503)
    mismatch=false; revoke=true
    expect((await post({port:25565})).statusCode).toBe(403)
    expect((await post({port:25565})).statusCode).toBe(403)
    expect(calls).toBe(3)
  },15000)

  it('does not re-run a command lost before acceptance, and never turns a missing receipt into success',async()=>{
    const first=await connect();await fileSocket(first.session)
    run=ws=>ws.terminate()
    const {id,res}=await submit();expect(res.statusCode).toBe(202)
    await eventually(()=>state(id)?.error==='SESSION_INTERRUPTED')
    const next=await connect();expect(next.session).not.toBe(first.session)
    await eventually(()=>checks.some(ids=>ids.includes(id)))
    expect((await get(id)).json()).toMatchObject({id,status:'unknown',error:'SESSION_INTERRUPTED'})
    expect((await submit(id)).res.json()).toMatchObject({id,status:'unknown'})
    expect(runs.map(d=>d.id)).toEqual([id])
  },15000)
  it('obtains a retained result after receipt loss using a check, never a second run',async()=>{
    const first=await connect();await fileSocket(first.session)
    run=(ws,d)=>ws.send(JSON.stringify({type:'receipt',receipt:{id:d.id,status:'received',serverId:server,error:null}}))
    const {id,res}=await submit();expect(res.statusCode).toBe(202)
    await eventually(()=>state(id)?.status==='received')
    // Admission was observed. The fixture records completion but drops the socket
    // before delivering it; a different session may only query that existing ID.
    receipts.set(id,{id,status:'succeeded',serverId:server,error:null})
    first.ws.terminate()
    await eventually(()=>state(id)?.status==='unknown')
    const next=await connect();expect(next.session).not.toBe(first.session)
    await eventually(()=>state(id)?.status==='succeeded')
    expect((await get(id)).json()).toMatchObject({id,status:'succeeded',effect:'stdin-written'})
    next.ws.terminate()
    await eventually(()=>next.ws.readyState===WebSocket.CLOSED)
    expect((await submit(id)).res.json()).toMatchObject({id,status:'succeeded',effect:'stdin-written'})
    expect(runs.map(d=>d.id)).toEqual([id])
  },15000)
  it('preserves a terminal receipt obtained before interruption across a changed game and transport generation',async()=>{
    const first=await connect();await fileSocket(first.session)
    run=(ws,d)=>ws.send(JSON.stringify({type:'receipt',receipt:{id:d.id,status:'succeeded',serverId:server,error:null}}))
    const {id,res}=await submit();expect(res.statusCode).toBe(202)
    await eventually(()=>state(id)?.status==='succeeded')
    first.ws.terminate();await eventually(()=>first.ws.readyState===WebSocket.CLOSED)
    const next=await connect();expect(next.session).not.toBe(first.session)
    const oldGeneration=generation;generation='running:'+randomUUID()
    next.ws.send(JSON.stringify({type:'inventory',servers:[{id:server,name:'fixture',software:'vanilla',version:'1.21.4',port:25565,managed:true,state:'running',generation,lastExitCode:null}]}))
    await eventually(()=>(db.native.prepare('SELECT inventory FROM remote_inventory WHERE node=?').get(node) as {inventory:string}).inventory.includes(generation))
    await fileSocket(next.session)
    expect((await submit(undefined,oldGeneration)).res.json().error.code).toBe('STATE_CHANGED')
    expect((await get(id)).json()).toMatchObject({id,status:'succeeded',effect:'stdin-written'})
    expect(runs.map(d=>d.id)).toEqual([id])
  },15000)
  it('reconciles an older durable receipt despite more than one batch of newer unresolved operations',async()=>{
    const now=Date.now(),id=randomUUID(),old=randomUUID(),wrongKey=randomUUID(),other=randomUUID(),otherId=randomUUID()
    const recentIds=Array.from({length:100},()=>randomUUID())
    db.native.prepare("INSERT INTO agent_nodes(id,name) VALUES(?,'other node')").run(other)
    const insert=db.native.prepare("INSERT INTO remote_commands(id,node,session,deadline,action,status,server_id,created,key_fingerprint) VALUES(?,?,?,?,?,'unknown',?,?,?)")
    function seed(id:string,at:number,n=node,stamp=fingerprint){insert.run(id,n,randomUUID(),at,JSON.stringify({type:'console',serverId:server,command:'list'}),server,at,stamp)}
    seed(old,now-25*3600000);seed(id,now-2*3600000);seed(wrongKey,now-2000,node,'different');seed(otherId,now-2000,other)
    for(const key of recentIds)seed(key,now-1000)
    for(const key of [id,old])receipts.set(key,{id:key,serverId:server,status:'succeeded',error:null})
    await connect()
    await expect.poll(()=>({
      withinDay:state(id)?.status,olderThanDay:state(old)?.status,
      recentChecked:recentIds.filter(key=>checks.some(ids=>ids.includes(key))).length,
    }),{timeout:10000,interval:50}).toEqual({withinDay:'succeeded',olderThanDay:'succeeded',recentChecked:recentIds.length})
    expect(checks.every(ids=>ids.length<=48&&!ids.includes(wrongKey)&&!ids.includes(otherId))).toBe(true)
    expect(runs).toEqual([])
  },15000)
  it('distinguishes a dropped in-flight file listing from no file channel and a fresh confirmed read',async()=>{
    const runtime=await connect(), files=await fileSocket(runtime.session)
    let listings=0
    files.once('message',raw=>{expect(JSON.parse(raw.toString()).method).toBe('list');listings++;files.terminate()})
    const list=()=>app.inject({url:root+'/'+node+'/servers/'+server+'/files',headers})
    const inFlight=await list()
    expect(inFlight.statusCode).toBe(503);expect(inFlight.json().error.code).toBe('FILE_OPERATION_UNCONFIRMED')
    const offline=await list()
    expect(offline.statusCode).toBe(503);expect(offline.json().error.code).toBe('REMOTE_FILES_OFFLINE')
    const fresh=await fileSocket(runtime.session)
    fresh.on('message',raw=>{const frame=JSON.parse(raw.toString());listings++;fresh.send(JSON.stringify({id:frame.id,ok:true,value:{
      serverId:server,path:'',breadcrumbs:[],entries:[],truncated:false,trashCount:0,canCreate:false,canUpload:false,mutationReason:null}}))})
    const ok=await list();expect(ok.statusCode,ok.body).toBe(200);expect(ok.json().serverId).toBe(server)
    expect(listings).toBe(2);expect(runs).toEqual([])
  },15000)
})
