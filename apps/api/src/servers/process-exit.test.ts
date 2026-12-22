import {describe,it,expect} from 'vitest'
import {mkdtemp,stat,writeFile,symlink,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {cause,fatalReport} from './process-exit.js'
describe('exit evidence, not attributed causes',()=>{
  it('never calls a signal OOM or a failed stop clean; no fabricated reason from an absent code',()=>{
    expect(cause(null,'SIGKILL',true,false)).toBe('signal')
    expect(cause(7,null,true,false)).toBe('nonzero-exit')
    expect(cause(null,null,false,null)).toBe('unknown')
    expect(cause(0,null,false,false)).toBe('clean-exit')
  })
  it('accepts a matching current JVM fatal header only, never follows report symlinks',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'jvm-exit-'))
    try{
      const inode=await stat(dir),file=join(dir,'hs_err_pid1234.log')
      const body='# A fatal error has been detected by the Java Runtime Environment:\n#  SIGSEGV at pc=0x0, pid=1234, tid=1\n'
      await writeFile(file,body)
      expect(await fatalReport(dir,inode,1234,Date.now()-1e4)).toBe(true)
      expect(await fatalReport(dir,inode,1234,Date.now()+1e4)).toBe(false)
      expect(await fatalReport(dir,inode,1235,0)).toBe(false)
      await symlink(file,join(dir,'hs_err_pid5555.log'))
      expect(await fatalReport(dir,inode,5555,0)).not.toBe(true)
    }finally{await rm(dir,{recursive:true,force:true})}
  })
})
