import { afterEach, expect, it, vi } from 'vitest'
import { getLegacyArchiveServers } from './legacy-archive'

const a={id:'11111111-1111-4111-8111-111111111111',name:'Archived Alpha'}
const b={id:'22222222-2222-4222-8222-222222222222',name:'Archived Beta'}
const response=(body:unknown)=>new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}})
afterEach(()=>vi.unstubAllGlobals())

it('loads the historical identities through the dedicated admin archive endpoint, not live node inventory',async()=>{
  const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(response({servers:[a],nextOffset:1})).mockResolvedValueOnce(response({servers:[b],nextOffset:null}))
  vi.stubGlobal('fetch',fetcher)
  expect(await getLegacyArchiveServers()).toEqual([a,b])
  expect(fetcher.mock.calls.map(x=>x[0])).toEqual(['/api/v1/admin/legacy-archive/servers?offset=0&limit=500','/api/v1/admin/legacy-archive/servers?offset=1&limit=500'])
})
it('rejects repeated archive offsets and malformed identities instead of inventing records',async()=>{
  const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(response({servers:[a],nextOffset:0})).mockResolvedValueOnce(response({servers:[{id:'not-a-server-id',name:'Unknown'}],nextOffset:null}))
  vi.stubGlobal('fetch',fetcher)
  await expect(getLegacyArchiveServers()).rejects.toThrow()
  await expect(getLegacyArchiveServers()).rejects.toThrow()
})
