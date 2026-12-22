import {join} from 'node:path'
import {constants} from 'node:fs'
import {open} from '../servers/scoped-filesystem.js'
import {workspaceLogQuery,workspaceLists,z} from '@mmsmanager/shared/file-link'
import {setImmediate as yieldIo} from 'node:timers/promises'
import type {ServerConsoleEntry,ServerPlayerAction} from '@mmsmanager/shared'
import type {ServerProviderRegistry} from '../providers/provider.js'

const empty=z.object({}).strict()
export function logEvidence(e:ServerConsoleEntry):ServerConsoleEntry {
  const match=/^(?:\[((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:[.,]\d{3})?)\] )?\[[^\]\r\n]{1,100}\/(INFO|DEBUG|TRACE|WARN|ERROR|FATAL)\]:/.exec(e.message)
  // Paper's dedicated console emits a compact timestamp + level envelope without
  // a thread field. Only a complete, explicitly recognized prefix supplies evidence.
  const paper=match ? null : /^\[((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:[.,]\d{3})?) (INFO|DEBUG|TRACE|WARN|ERROR|FATAL)\]:/.exec(e.message)
  const frame=match??paper
  const levels:Record<string,ServerConsoleEntry['severity']>={INFO:'info',WARN:'warn',ERROR:'error',DEBUG:'debug',TRACE:'debug',FATAL:'error'}
  const process=e.source==='stdout'||e.source==='stderr'
  return {...e,receivedAt:e.occurredAt,eventClock:process?frame?.[1]??null:null,
    severity:process ? levels[frame?.[2]??'']??'unknown' : e.severity}
}
async function names(dir:string,file:'ops.json'|'banned-players.json'|'whitelist.json') {
  try {
    const fd=await open(join(dir,file),constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
    try {
      const st=await fd.stat()
      if(!st.isFile()||st.nlink!==1||st.size>256*1024)return null
      const buf=Buffer.alloc(st.size+1)
      const n=(await fd.read(buf,0,buf.length,0)).bytesRead, after=await fd.stat()
      if(n!==st.size||after.nlink!==1||after.ctimeMs!==st.ctimeMs)return null
      const values=z.array(z.object({name:z.string().regex(/^[A-Za-z0-9_]{3,16}$/)})).max(2048).parse(JSON.parse(buf.subarray(0,n).toString('utf8')))
      return [...new Set(values.map(v=>v.name))].sort()
    } finally {await fd.close()}
  } catch{return null}
}
// A command echo alone is never a promotion or ban. Process output and a
// separate observed postcondition must agree; unsupported formats stay unverified.
export async function corroboratePlayer(provider:ServerProviderRegistry,s:string,dir:string,action:ServerPlayerAction,name:string|null){
  if(action==='whitelist-list') return true
  if(!name)return false
  if(action==='kick'){
    const snapshot=await provider.call(s,'players','players')
    return snapshot.state==='authoritative'&&!snapshot.names.some(n=>n.toLowerCase()===name.toLowerCase())
  }
  const which = action==='op'||action==='deop'?'ops.json':action==='ban'||action==='pardon'?'banned-players.json':'whitelist.json'
  const matched=(await names(dir,which))?.some(n=>n.toLowerCase()===name.toLowerCase())
  return matched!==undefined && matched===(action==='op'||action==='ban'||action==='whitelist-add')
}
export async function readWorkspace(provider:ServerProviderRegistry,s:string,dir:string,method:string,input:unknown) {
  if(method==='wsLogs'){
    const q=workspaceLogQuery.parse(input)
    // The Local Provider retains at most 5,000 display records for each server.
    // Scan small pages for truthful historical severity (legacy severity was heuristic).
    const newer=q.forward===true||(q.after!==undefined&&q.after>0)
    const entries:ServerConsoleEntry[]=[]
    let cursor=q.before??q.after??0, exhausted=false, high=0
    for(let i=0;i<80 && entries.length<=q.limit;i++){
      if(i>0)await yieldIo()
      const n=await provider.call(s,'consoleRead','console',newer?cursor:0,80,q.sessionId,newer?undefined:cursor||undefined,newer)
      const rows=newer?n.entries:n.entries.reverse()
      for(const row of rows){
        high=Math.max(high,row.id)
        const e=logEvidence(row)
        if((!q.severity||q.severity===e.severity)&&(!q.search||e.message.toLowerCase().includes(q.search.toLowerCase())))entries.push(e)
        if(entries.length>q.limit)break
      }
      const next=newer?n.nextAfter:n.olderThan
      if(next===null){exhausted=true;break}
      if(cursor===next)break
      cursor=next
    }
    const more=entries.length>q.limit || !exhausted
    const page=entries.slice(0,q.limit)
    if(!newer)page.reverse()
    return {sessionId:q.sessionId,entries:page,scannedThrough:newer&&more?(page.at(-1)?.id??0):high,nextAfter:newer&&more?page.at(-1)?.id??null:null,olderThan:!newer&&more?page[0]?.id??null:null}
  }
  empty.parse(input)
  if(method==='wsSessions')return {sessions:await provider.call(s,'consoleRead','consoleSessions')}
  if(method==='wsPlayers')return {players:await provider.call(s,'players','players')}
  if(method==='wsLists'){
    const [onlineMode,ops,bans,whitelist]=await Promise.all([
      provider.call(s,'properties','get').then(p=>p.settings.onlineMode).catch(()=>null),
      names(dir,'ops.json'),names(dir,'banned-players.json'),names(dir,'whitelist.json')
    ])
    return workspaceLists.parse({onlineMode,ops,bans,whitelist})
  }
  throw new Error('Unsupported workspace read')
}
