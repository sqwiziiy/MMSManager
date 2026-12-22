import {describe,it,expect} from 'vitest'
import {randomUUID} from 'node:crypto'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {type ServerConsoleEntry} from '@mmsmanager/shared'
import {gameInput,remoteAction,freshWorkspaceId} from '@mmsmanager/shared/remote'
import {workspaceLogQuery} from '@mmsmanager/shared/file-link'
import {ServerProviderRegistry} from '../providers/provider.js'
import {logEvidence,readWorkspace,corroboratePlayer} from './workspace.js'
import {inFileScope} from '../servers/scoped-filesystem.js'

const sid=randomUUID(),server=randomUUID(),at='2026-01-02T03:04:05.000Z'
const make=(id:number,message:string):ServerConsoleEntry=>({id,source:'stdout',occurredAt:at,message,severity:'info'})
const rows=Array.from({length:5000},(_,i)=>make(i+1,i%43===0?'[09:15:56] [Server thread/WARN]: Retained example':'unstructured'))
const provider=new ServerProviderRegistry(id=>id===server?'local':undefined,[{id:'local',operations:{
  consoleRead:{consoleSessions:async()=>[],console:async(_id,after,limit,sessionId,before,forward=false)=>{
    if(sessionId!==sid)throw Error('wrong session')
    const asc=forward||after>0,eligible=asc?rows.filter(e=>e.id>after):rows.filter(e=>before===undefined||e.id<before).reverse()
    const slice=eligible.slice(0,limit);if(!asc)slice.reverse()
    return {sessionId,entries:slice,nextAfter:asc&&eligible.length>limit?slice.at(-1)!.id:null,olderThan:!asc&&eligible.length>limit?slice[0]!.id:null}
  }},players:{players:async()=>({serverId:server,state:'unavailable',source:'unavailable',sampledAt:null,names:[],reason:'No trusted response'})}
}}])

describe('negotiated workspace and evidence',()=>{
  it('will not re-admit a retired command id after receipt cleanup',()=>{
    const now=Date.now(),t=now.toString(16).padStart(12,'0'),v=t.slice(0,8)+'-'+t.slice(8)+'-7'+randomUUID().slice(15)
    expect(freshWorkspaceId(v,now)).toBe(true)
    expect(freshWorkspaceId(v,now+60000)).toBe(true)
    expect(freshWorkspaceId(v,now+60001)).toBe(false)
    expect(freshWorkspaceId(v,now-5001)).toBe(false)
    expect(freshWorkspaceId(randomUUID(),now)).toBe(false)
  })
  it('carries Minecraft text unchanged; invalid multi-line/control fields fail schema validation',()=>{
    for(const text of ['example:balance @p','tellraw @a {"text":"Привет 🌍, \\"Alex\\"!"}','  say 👩‍💻  ']){
      expect(gameInput.parse(text)).toBe(text)
      expect(remoteAction.parse({type:'minecraft',serverId:server,generation:'running:'+sid,command:text})).toMatchObject({command:text})
    }
    for(const text of ['','   ','say\rnext','say\nnext','say\u0000','x\u0085','x\u2028','x\u2029','x\u202e','x'.repeat(2049)])expect(gameInput.safeParse(text).success).toBe(false)
    expect(remoteAction.safeParse({type:'player',action:'op',serverId:server,generation:'running:'+sid,username:'Alice'}).success).toBe(false)
    expect(remoteAction.safeParse({type:'minecraft',serverId:server,generation:'running:------------------------------------',command:'list'}).success).toBe(false)
  })
  it('does not turn warning words, stderr or an unrecognizable event clock into severity/time',()=>{
    expect(logEvidence({...make(4,'warning in chat'),source:'stderr'})).toMatchObject({severity:'unknown',eventClock:null,receivedAt:at})
    expect(logEvidence(make(5,'[09:15:56] [Server thread/INFO]: <Alex> ERROR'))).toMatchObject({severity:'info',eventClock:'09:15:56',receivedAt:at})
  })
  it('recognizes the Paper console envelope, not bracketed timestamps embedded in chat',()=>{
    expect(logEvidence(make(6,'[20:15:17 INFO]: MMS fixture: Плагин с пробелами'))).toMatchObject({severity:'info',eventClock:'20:15:17'})
    expect(logEvidence(make(7,'<player> [20:15:17 INFO]: text'))).toMatchObject({severity:'unknown',eventClock:null})
    expect(logEvidence(make(8,'[27:98:76 WARN]: text'))).toMatchObject({severity:'unknown',eventClock:null})
  })
  it('scopes historical pages and returns descending/ascending cursors over filtered rows',async()=>{
    const args={sessionId:sid,limit:8,search:'example',severity:'warn'}
    const read=async(q:object)=>await readWorkspace(provider,server,'','wsLogs',{...args,...q}) as {entries:ServerConsoleEntry[];olderThan:number|null;nextAfter:number|null}
    const latest=await read({}),older=await read({before:latest.olderThan})
    expect(latest.entries).toHaveLength(8);expect(older.entries).toHaveLength(8)
    expect(older.entries.at(-1)!.id).toBeLessThan(latest.entries[0]!.id)
    const forward=await read({after:older.entries.at(-1)!.id})
    expect(forward.entries).toEqual(latest.entries)
    expect(forward.nextAfter).toBeNull()
    await expect(read({sessionId:randomUUID()})).rejects.toThrow()
    await expect(readWorkspace(provider,randomUUID(),'','wsLogs',args)).rejects.toThrow()
    expect(workspaceLogQuery.safeParse({...args,limit:500}).success).toBe(false)
  })
  it('returns unknown for unreadable lists and requires corroborated postconditions',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'node-player-names-'))
    try{
      await writeFile(join(dir,'ops.json'),JSON.stringify([{name:'Alice',uuid:randomUUID()}]))
      await writeFile(join(dir,'whitelist.json'),'not a list')
      await inFileScope([dir],async()=>{
        expect(await readWorkspace(provider,server,dir,'wsLists',{})).toEqual({ops:['Alice'],bans:null,whitelist:null,onlineMode:null})
        expect(await corroboratePlayer(provider,server,dir,'op','ALICE')).toBe(true)
        expect(await corroboratePlayer(provider,server,dir,'deop','Alice')).toBe(false)
        expect(await corroboratePlayer(provider,server,dir,'pardon','Bob')).toBe(false)
        expect(await corroboratePlayer(provider,server,dir,'kick','Bob')).toBe(false)
      })
    }finally{await rm(dir,{recursive:true,force:true})}
  })
})
