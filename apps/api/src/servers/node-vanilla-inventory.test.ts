import {randomUUID} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,rm,link,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {it,expect} from 'vitest'
import {openDatabase} from '../db/client.js'
import {users,localServers} from '../db/schema.js'
import {ServerRegistry} from './registry.js'
import {ServerProcessManager} from './processes.js'
import {ServerFileService} from './files.js'
import {inFileScope} from './scoped-filesystem.js'

it('projects real Vanilla-layout names for an administrator without opening protected file access',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'node-vanilla-inventory-')), db=await openDatabase({path:join(temp,'test.sqlite')})
  const reg=new ServerRegistry(db.db,temp,{MMSMANAGER_SERVER_ROOT:join(temp,'servers')}), proc=new ServerProcessManager(db.db,reg)
  try {
    await reg.prepare()
    const id=randomUUID(), actor='runtime-service',now=new Date().toISOString(),root=join(reg.managedRoot,'vanilla')
    const dirs=async (names:string[])=>{for(const n of names)await mkdir(join(root,n),{recursive:true})}
    const files=async(names:string[],value='fixture')=>{for(const n of names)await writeFile(join(root,n),value)}
    await dirs(['logs','versions/1.21.4','world','libraries/com/mojang'])
    const dedicated=['server.jar','start.sh','ops.json','whitelist.json','banned-ips.json','banned-players.json','usercache.json','eula.txt','server.properties']
    await files(dedicated)
    await files(['server.properties'],'level-name=world\nrcon.password=fixture-only-value\n')
    await files(['versions/1.21.4/server-1.21.4.jar','world/level.dat','logs/latest.log'])
    await db.db.insert(users).values({id:actor,username:actor,usernameKey:actor,displayName:actor,passwordHash:'!',role:'member',enabled:false,createdAt:now,updatedAt:now,passwordChangedAt:now}).run()
    await db.db.insert(localServers).values({id,name:'Vanilla fixture',directory:root,source:'created',software:'vanilla',version:'1.21.4',jarName:'server.jar',javaPath:null,javaMajor:21,minMemoryMb:512,maxMemoryMb:1024,port:25565,eula:'accepted',managed:true,worldFolders:'[]',createdBy:actor,createdAt:now,updatedAt:now}).run()
    await proc.prepare()
    const svc=new ServerFileService(db.db,reg,proc), scoped=<T>(fn:()=>Promise<T>)=>inFileScope([root,join(temp,'server-file-recoveries')],fn)
    const list=(path='',version?:2)=>scoped(()=>svc.list(id,path,actor,version))
    expect((await list()).entries.map(e=>e.name)).toEqual(['logs']) // pre-v2 native report
    const inventory=await list('',2), names=inventory.entries.map(e=>e.name)
    expect(inventory.inventoryVersion).toBe(2)
    expect(names.sort()).toEqual([...dedicated,'logs','world','libraries','versions'].sort())
    for(const entry of inventory.entries.filter(e=>e.nodeView)){
      expect(entry).toMatchObject({canRead:false,canDownload:false,canEdit:false,canRename:false,canTrash:false})
    }
    expect(inventory.entries.find(e=>e.name==='server.properties')?.nodeView).toBe('properties')
    expect(inventory.entries.find(e=>e.name==='world')?.nodeView).toBe('worlds')
    expect(inventory.entries.find(e=>e.name==='whitelist.json')?.nodeView).toBe('players')
    expect(inventory.entries.find(e=>e.name==='versions')?.nodeView).toBe('browse')
    expect((await list('versions/1.21.4',2))).toMatchObject({canCreate:false,canUpload:false,entries:[{name:'server-1.21.4.jar',nodeView:'locked'}]})
    for(const file of ['server.properties','server.jar','eula.txt','versions/1.21.4/server-1.21.4.jar','world/level.dat']){
      await expect(scoped(()=>svc.read(id,file,actor))).rejects.toMatchObject({code:'FILE_PROTECTED'})
      await expect(scoped(()=>svc.download(id,file,actor))).rejects.toMatchObject({code:'FILE_PROTECTED'})
    }
    await expect(list('world',2)).rejects.toMatchObject({code:'FILE_PROTECTED'})
    await expect(list('versions')).rejects.toMatchObject({code:'FILE_PROTECTED'})

    // Include ordinary modded content, dedicated subsystems and ambiguous/private entries.
    await dirs(['config','mods','plugins','backups','EasyAuth','second-world','libraries/shadow','libraries/gOoGlE','libraries/Google','.mmsmanager','defaultconfigs','．ｆａｂｒｉｃ'])
    await files(['README.txt','config/options.json','private-key.txt','world/token.txt','second-world/level.dat','libraries/shadow/level.dat'])
    await writeFile(join(temp,'outside.txt'),'outside')
    await link(join(temp,'outside.txt'),join(root,'external.jar'));await symlink(join(temp,'outside.txt'),join(root,'linked.jar'))
    await symlink(temp,join(root,'versions','alias'))
    const next=await list('',2)
    expect(next.entries.find(e=>e.name==='README.txt')).toMatchObject({canRead:true,canDownload:true,canEdit:true})
    expect((await list('config',2)).entries[0]).toMatchObject({name:'options.json',canEdit:true})
    for(const [name,nodeView] of [['mods','mods'],['plugins','plugins'],['backups','backups'],['EasyAuth','locked'],['defaultconfigs','locked'],['second-world','worlds']]){
      expect(next.entries.find(e=>e.name===name)).toMatchObject({nodeView,canDownload:false})
      await expect(list(name!,2)).rejects.toMatchObject({code:'FILE_PROTECTED'})
    }
    for(const x of ['external.jar','linked.jar','.mmsmanager','private-key.txt','．ｆａｂｒｉｃ'])expect(next.entries.map(e=>e.name)).not.toContain(x)
    expect((await list('libraries',2)).entries.map(e=>e.name)).toEqual(['com'])
    await expect(list('libraries/shadow',2)).rejects.toMatchObject({code:'FILE_PROTECTED'})
    expect((await list('versions',2)).entries.map(e=>e.name)).toEqual(['1.21.4'])
    await expect(list('versions/alias',2)).rejects.toThrow()
    expect(JSON.stringify(next)).not.toContain(temp)
  } finally {try {await proc.shutdown()}finally{db.native.close();await rm(temp,{recursive:true,force:true})}}
})
