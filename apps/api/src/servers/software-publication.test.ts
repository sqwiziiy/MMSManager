import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {planCore,publishCore,undoCore} from './software-publication.js'
describe('durable private node core publication',()=>{
 let dir:string,live:string,rb:string,stage:string
 const plan=()=>planCore(live,rb,stage,['server.jar','versions','libraries'],new AbortController().signal)
 beforeEach(async()=>{
   dir=await mkdtemp(join(tmpdir(),'node-core-'));live=join(dir,'live');rb=join(dir,'private','server','operation');stage=join(rb,'.stage')
   await mkdir(join(live,'versions'),{recursive:true});await mkdir(join(stage,'libraries'),{recursive:true})
   await writeFile(join(live,'server.jar'),'old core');await writeFile(join(stage,'server.jar'),'new core')
   await writeFile(join(live,'versions','old'),'old library');await writeFile(join(stage,'libraries','new'),'new library')
 })
 afterEach(async()=>rm(dir,{recursive:true,force:true}))
 it.each(['before','after-first-park','after-all-parked','after-first-publish','after-all-published'])('recovers %s idempotently and keeps every prior byte before restoring',async(phase)=>{
   const m=await plan()
   if(phase==='after-all-published')await publishCore(live,rb,stage,m)
   else if(phase!=='before'){
     await rename(join(live,'server.jar'),join(rb,'server.jar'))
     if(phase!=='after-first-park')await rename(join(live,'versions'),join(rb,'versions'))
     if(phase==='after-first-publish')await rename(join(stage,'server.jar'),join(live,'server.jar'))
   }
   await undoCore(live,rb,m);await undoCore(live,rb,m)
   expect(await readFile(join(live,'server.jar'),'utf8')).toBe('old core')
   expect(await readFile(join(live,'versions','old'),'utf8')).toBe('old library')
   await expect(readFile(join(live,'libraries','new'))).rejects.toMatchObject({code:'ENOENT'})
 })
 it('does not delete an unrecognized occupant or the parked original during ambiguous recovery',async()=>{
   const m=await plan()
   await rename(join(live,'server.jar'),join(rb,'server.jar'))
   await writeFile(join(live,'server.jar'),'distinct retained core')
   await expect(undoCore(live,rb,m)).rejects.toMatchObject({code:'SOFTWARE_RECOVERY_REQUIRED'})
   expect(await readFile(join(live,'server.jar'),'utf8')).toBe('distinct retained core')
   expect(await readFile(join(rb,'server.jar'),'utf8')).toBe('old core')
 })
})
