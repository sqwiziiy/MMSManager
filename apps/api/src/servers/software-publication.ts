import {constants} from 'node:fs'
import {realpath} from 'node:fs/promises'
import {open,lstat,readdir} from './scoped-filesystem.js'
import {fsop} from './world-fs.js'
import {basename,dirname,join} from 'node:path'
import {z} from '@mmsmanager/shared/file-link'
const identity=z.object({dev:z.number().int().nonnegative(),ino:z.number().int().positive(),dir:z.boolean()}).strict()
const name=z.string().regex(/^(?:libraries|versions|start\.sh|[A-Za-z0-9][A-Za-z0-9_ .+-]{0,160}\.jar)$/)
export const publication=z.object({paths:z.array(z.object({name,old:identity.nullable(),next:identity.nullable()}).strict()).max(12),
  root:identity,rollback:identity}).strict()
type Id=z.infer<typeof identity>
type Manifest=z.infer<typeof publication>
function unsafe():never{throw Object.assign(new Error('Core publication is ambiguous. All remaining copies were retained.'),{code:'SOFTWARE_RECOVERY_REQUIRED'})}
const matches=(a:Id|null,b:Id|null)=>a===null?b===null:b!==null&&a.ino===b.ino&&a.dev===b.dev&&a.dir===b.dir
async function get(path:string){
 const st=await lstat(path).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e})
 if(!st)return null
 if(st.isSymbolicLink()||!(st.isDirectory()||(st.isFile()&&st.nlink===1)))return unsafe()
 return {ino:st.ino,dev:st.dev,dir:st.isDirectory()}
}
async function sync(path:string,dir:boolean){
 const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK|(dir?constants.O_DIRECTORY:0))
 try{await f.sync()}finally{await f.close()}
}
export async function planCore(root:string,rollback:string,stage:string,names:string[],signal:AbortSignal){
 const rootId=await get(root),rb=await get(rollback);if(!rootId?.dir||!rb?.dir||rootId.dev!==rb.dev||await realpath(rollback)!==rollback)return unsafe()
 const paths=[]
 let entries=0
 const flush=async(path:string,depth:number):Promise<void>=>{
   signal.throwIfAborted()
   if(++entries>100_000||depth>32)return unsafe()
   const id=await get(path)
   if(!id||id.dev!==rootId.dev)return unsafe()
   if(id.dir){for(const item of await readdir(path))await flush(join(path,item),depth+1)}
   await sync(path,id.dir)
 }
 await flush(stage,0)
 for(const n of new Set(names)){
   name.parse(n)
   const old=await get(join(root,n)),next=await get(join(stage,n))
   if(old&&old.dev!==rootId.dev||next&&next.dev!==rootId.dev)return unsafe()
   if(old||next)paths.push({name:n,old,next})
 }
 for(const p of [rollback,dirname(rollback),dirname(dirname(rollback)),root])await sync(p,true)
 return publication.parse({root:rootId,rollback:rb,paths})
}
async function parents(root:string,rb:string,m:Manifest){
 if(await realpath(root)!==root||await realpath(rb)!==rb||!matches(await get(root),m.root)||!matches(await get(rb),m.rollback))return unsafe()
}
const key=(id:Id)=>id.dev+':'+id.ino
async function move(from:string,to:string,want:Id){
 if(!matches(await get(from),want)||await get(to))return unsafe()
 const source=await get(dirname(from)),dest=await get(dirname(to))
 if(!source?.dir||!dest?.dir)return unsafe()
 await fsop('move-core',{dir:dirname(from),rootIdentity:key(source),name:basename(from),identity:key(want),directory:want.dir,toDir:dirname(to),toRootIdentity:key(dest),toName:basename(to)})
 if(!matches(await get(to),want))return unsafe()
}
export async function publishCore(root:string,rb:string,stage:string,m:Manifest){
 await parents(root,rb,m)
 for(const p of m.paths)if(p.old)await move(join(root,p.name),join(rb,p.name),p.old)
 for(const p of m.paths)if(p.next)await move(join(stage,p.name),join(root,p.name),p.next)
}
// Idempotent reverse replay: only move identities authenticated by the private
// durable journal. Never erase either side and refuse unrelated occupying objects.
export async function undoCore(root:string,rb:string,raw:unknown){
 const m=publication.parse(raw)
 await parents(root,rb,m)
 for(const p of m.paths){
   const live=await get(join(root,p.name)),old=await get(join(rb,p.name)),saved=await get(join(rb,'.new-'+p.name))
   if(live&&!matches(live,p.old)&&!matches(live,p.next)||old&&!matches(old,p.old)||saved&&!matches(saved,p.next))return unsafe()
   if(p.old&&!matches(live,p.old)&&!matches(old,p.old))return unsafe()
   if(live&&matches(live,p.next)&&saved)return unsafe()
 }
 for(const p of m.paths){
   const live=await get(join(root,p.name))
   if(live&&matches(live,p.next))await move(join(root,p.name),join(rb,'.new-'+p.name),live)
   if(p.old&&!matches(await get(join(root,p.name)),p.old))await move(join(rb,p.name),join(root,p.name),p.old)
 }
 for(const p of m.paths)if(!matches(await get(join(root,p.name)),p.old))return unsafe()
 await sync(root,true);await sync(rb,true)
}
