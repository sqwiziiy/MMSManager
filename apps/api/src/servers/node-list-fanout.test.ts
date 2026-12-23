import {randomUUID,createHash} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,rm,symlink,link} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe,it,expect} from 'vitest'
import {openDatabase} from '../db/client.js'
import {users,localServers} from '../db/schema.js'
import {ServerRegistry} from './registry.js'
import {ServerProcessManager} from './processes.js'
import {ServerFileService} from './files.js'
import {nodeRootHints} from '../nodes/root-directory-hints.js'
import {inFileScope} from './scoped-filesystem.js'

describe('node explorer under directory fanout',()=>{
  it('lists safe sibling directories within the 500-entry UI limit without exhausting pinned handles or exposing protected data',async()=>{
    const temp=await mkdtemp(join(tmpdir(),'mms-node-visible-'))
    const db=await openDatabase({path:join(temp,'test.sqlite')})
    const reg=new ServerRegistry(db.db,temp,{MMSMANAGER_SERVER_ROOT:join(temp,'servers')})
    const proc=new ServerProcessManager(db.db,reg)
    try{
      await reg.prepare()
      const now=new Date().toISOString(), id=randomUUID(), actor='runtime-service'
      const directory=join(reg.managedRoot,'fixture'),world=join(directory,'custom-island')
      await mkdir(world,{recursive:true});await writeFile(join(world,'level.dat'),'fixture')
      const names=Array.from({length:210},(_,i)=>'module-'+String(i).padStart(3,'0'))
      for(const name of names)await mkdir(join(directory,name))
      await mkdir(join(directory,'crash-reports'));await mkdir(join(directory,'mods'))
      for(const protectedName of ['defaultconfigs','datapacks','EasyAuth','world','configurations','cache','.mmsmanager','plugins','PLUGINS'])await mkdir(join(directory,protectedName))
      await writeFile(join(directory,'EasyAuth','users.json'),'private fixture')
      await mkdir(join(temp,'not-a-backup'));await symlink(join(temp,'not-a-backup'),join(directory,'backups'))
      const report=Buffer.from('test crash report\n'), reportName='crash-reports/report.txt'
      await writeFile(join(directory,reportName),report);await writeFile(join(directory,'server.properties'),'level-name=custom-island\n')
      await writeFile(join(directory,'.hidden'),'x')
      await writeFile(join(temp,'private.txt'),'fixture private')
      await symlink(join(temp,'private.txt'),join(directory,'alias.txt'))
      await link(join(temp,'private.txt'),join(directory,'hard-alias.txt'))
      await db.db.insert(users).values({id:actor,username:actor,usernameKey:actor,displayName:actor,passwordHash:'!',role:'member',enabled:false,createdAt:now,updatedAt:now,passwordChangedAt:now}).run()
      await db.db.insert(localServers).values({id,name:'Fixture',directory,source:'created',software:'fabric',version:'1.20.1',jarName:'server.jar',javaPath:null,javaMajor:17,minMemoryMb:512,maxMemoryMb:1024,port:25565,eula:'accepted',managed:true,worldFolders:'[]',createdBy:actor,createdAt:now,updatedAt:now}).run()
      await proc.prepare()
      const svc=new ServerFileService(db.db,reg,proc), scoped=<T>(fn:()=>Promise<T>)=>inFileScope([directory,join(temp,'server-file-recoveries')],fn)
      const list=await scoped(()=>svc.list(id,'',actor)), visible=list.entries.map(i=>i.name)
      expect(visible.filter(n=>n.startsWith('module-')).length).toBe(names.length)
      expect(list.truncated).toBe(false)
      expect(visible).toContain('crash-reports')
      const hints=await scoped(()=>nodeRootHints(directory))
      expect(hints).toEqual(['defaultconfigs','configurations','cache','datapacks','mods','world','EasyAuth'])
      expect(await nodeRootHints(directory)).toEqual([])
      for(const privatePath of ['EasyAuth/users.json','world/level.dat','defaultconfigs/settings.cfg']){
        await expect(scoped(()=>svc.read(id,privatePath,actor))).rejects.toMatchObject({code:'FILE_PROTECTED'})
      }
      expect(visible).not.toContain('EasyAuth')
      expect(visible).not.toContain('defaultconfigs')
      expect(visible).not.toContain('.mmsmanager')
      for(const name of ['alias.txt','hard-alias.txt','.hidden','custom-island'])expect(visible).not.toContain(name)
      const received=await scoped(async()=>{const d=await svc.download(id,reportName,actor), hash=createHash('sha256');for await(const chunk of d.stream) hash.update(chunk); return hash.digest('hex')})
      expect(received).toBe(createHash('sha256').update(report).digest('hex'))
    }finally{
      try{await proc.shutdown()}finally{db.native.close();await rm(temp,{recursive:true,force:true})}
    }
  })
})
