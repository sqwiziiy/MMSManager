import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProcessExitSummary } from '@mmsmanager/shared'

type Operation = {kind:'panel'|'schedule'|'supervisor'; action:'start'|'stop'|'restart'|'shutdown'; id:string|null}
const ops=new AsyncLocalStorage<Operation>()
export function withProcessOperation<T>(operation:Operation, fn:()=>T):T { return ops.run(operation,fn) }
export function currentProcessOperation(fallback:Operation):Operation {return ops.getStore()??fallback}

type Counters = {oom:number;oomKill:number}
type Cgroup = { file:string; dev:number; ino:number; before:Counters }
async function counters(file:string):Promise<Counters> {
  const raw=await readFile(file,'utf8')
  function get(name:string) {
    const n=Number(new RegExp('^'+name+' ([0-9]+)$','m').exec(raw)?.[1])
    if(!Number.isSafeInteger(n)||n<0)throw Error('unavailable')
    return n
  }
  return {oom:get('oom'),oomKill:get('oom_kill')}
}
// Only query the cgroup of the child we own, never resolve ".." from a
// namespace's /proc representation. Paths/contents never leave this helper.
export async function beginCgroup(pid:number,match:()=>Promise<boolean>):Promise<Cgroup|null> {
  try {
    if(!await match())return null
    const raw=await readFile('/proc/'+pid+'/cgroup','utf8'), group=/^0::(\/[^\n]*)$/m.exec(raw)?.[1]
    if(!group||group.split('/').some(v=>v==='..'||v==='.')||group.length>2048)return null
    const file=join('/sys/fs/cgroup',group,'memory.events'),s=await stat(file),before=await counters(file)
    return await match()?{file,dev:s.dev,ino:s.ino,before}:null
  } catch {return null}
}
export async function endCgroup(group:Cgroup|null) {
  if(!group)return null
  try {
    const s=await stat(group.file)
    if(s.dev!==group.dev||s.ino!==group.ino)return null
    const after=await counters(group.file)
    if(after.oom<group.before.oom||after.oomKill<group.before.oomKill)return null
    // Counters refer to the whole cgroup, NOT specifically to this JVM.
    return {oomDelta:after.oom-group.before.oom,oomKillDelta:after.oomKill-group.before.oomKill}
  } catch {return null}
}
export async function fatalReport(directory:string,dirIdentity:{dev:number;ino:number},pid:number|undefined,started:number):Promise<boolean|null>{
  if(!pid)return null
  let dir,fd
  try {
    dir=await open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
    const d=await dir.stat()
    if(d.dev!==dirIdentity.dev||d.ino!==dirIdentity.ino)return null
    // No directory walking, arbitrary filenames or reading a crash dump body.
    fd=await open('/proc/self/fd/'+dir.fd+'/hs_err_pid'+pid+'.log',constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    const st=await fd.stat()
    if(!st.isFile()||st.nlink!==1||st.mtimeMs+1000<started)return false
    const header=Buffer.alloc(4096),{bytesRead}=await fd.read(header,0,header.length,0)
    const text=header.subarray(0,bytesRead).toString('ascii')
    return /^# A fatal error has been detected by the Java Runtime Environment:/m.test(text) && new RegExp('\\bpid='+pid+'\\b').test(text)
  } catch(e) {return (e as NodeJS.ErrnoException).code==='ENOENT'?false:null}
  finally {await fd?.close().catch(()=>{});await dir?.close().catch(()=>{})}
}
export function cause(code:number|null,signal:NodeJS.Signals|null,requested:boolean,report:boolean|null):ProcessExitSummary['reason']{
  if(report===true)return 'jvm-fatal-report'
  if(signal)return 'signal'
  if(code===0)return requested?'graceful-stop':'clean-exit'
  return code===null?'unknown':'nonzero-exit'
}
