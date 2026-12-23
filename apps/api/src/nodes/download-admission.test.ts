import {describe,it,expect} from 'vitest'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {openDatabase} from '../db/client.js'
import {AuthService} from '../auth/service.js'
import {AvatarStore} from '../auth/avatar-store.js'
import {createApiApp} from '../routes.js'

describe('node-first download admission',()=>{
  it('separates a proxy peer’s polling quota, verified account scopes and the external peer ceiling',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'mms-transfer-admission-')), db=await openDatabase({path:join(dir,'fixture.sqlite')})
    const auth=new AuthService(db.native,dir), avatars=new AvatarStore(dir)
    const app=await createApiApp({db:db.db,timeZone:'UTC',auth,avatars,rateLimitMax:2})
    try{
      await auth.prepare(); await avatars.prepare()
      const password='temporary fixture only password 1!'
      const owner=await auth.bootstrap({token:(await readFile(auth.bootstrapPath,'utf8')).trim(),username:'owner',displayName:'Owner',password})
      const actor=auth.authenticate(owner.sessionToken)!
      await auth.createUser(actor,{username:'second',displayName:'Second',password,role:'administrator'})
      const first=await auth.login('second',password)
      const second=await auth.changePassword(auth.authenticate(first.sessionToken)!,password,password+'X')
      expect(second).toBeTruthy()
      const id=randomUUID(),srv=randomUUID(),url=`/api/v1/admin/nodes/${id}/servers/${srv}/files/download?path=crash-reports/report.txt`
      const get=(url:string,token?:string)=>app.inject({method:'GET',url,remoteAddress:'127.0.0.1',headers:{host:'127.0.0.1:4174',...(token?{cookie:'mmsmanager_session='+token}:{})}})
      for(let i=0;i<2;i++)expect((await get('/api/v1/auth/me',owner.sessionToken)).statusCode).toBe(200)
      expect((await get('/api/v1/auth/me',owner.sessionToken)).statusCode).toBe(429)
      for(let i=0;i<240;i++)expect((await get('/api/v1/admin/nodes/'+(i%2?'runtime':'telemetry'),owner.sessionToken)).statusCode).toBe(200)
      const pollLimited=await get('/api/v1/admin/nodes/telemetry',owner.sessionToken)
      expect(pollLimited.statusCode).toBe(429)
      expect(pollLimited.json().error.code).toBe('POLL_RATE_LIMITED')
      expect((await get('/api/v1/admin/nodes/runtime',second!.sessionToken)).statusCode).toBe(200)
      // No node is connected: an admitted request must return the actual unavailable/not-found
      // response, not an HTTP limiter success or synthetic file.
      for(let i=0;i<30;i++)expect([403,404,503]).toContain((await get(url,owner.sessionToken)).statusCode)
      const refused=await get(url,owner.sessionToken)
      expect(refused.statusCode).toBe(429)
      expect(refused.json().error.code).toBe('DOWNLOAD_RATE_LIMITED')
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0)
      expect([403,404,503]).toContain((await get(url,second!.sessionToken)).statusCode)
      expect((await get(url)).statusCode).toBe(401)
      let last=0
      for(let i=0;i<241;i++)last=(await get(url)).statusCode
      expect(last).toBe(429)
    }finally{await app.close();db.native.close();await rm(dir,{recursive:true,force:true})}
  })
})
