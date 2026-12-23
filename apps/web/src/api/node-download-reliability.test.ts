import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadRemoteFile } from './remote-file-transfer'

const base = '/api/v1/admin/nodes/4cede5ee-beec-4467-8fa4-b69e03e8adb6/servers/3ebcbd74-2ab4-45ac-8770-35db3dd7b50a'
const path = 'crash-reports/crash-2026-12-22-server.txt'
const data = new TextEncoder().encode('---- Minecraft Crash Report ----\nfixture\n')
const sum = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const file = (b: Uint8Array, size = b.byteLength, digest = sum(b)) => new Response(Uint8Array.from(b), { headers: {
  'content-length': String(size), 'x-content-sha256': digest, etag: '"'+digest+'"',
} })
const limited = (code: string, retryAfter?: string) => Response.json({error:{code, message:code}}, {
  status:429, headers:{'x-mms-request-id':'fixture-id', ...(retryAfter && {'retry-after':retryAfter})},
})

// Only models transactional writes, not side effects of native OS pickers.
function destination() {
  let disk = [19, 72], closed = 0, aborted = 0
  const picked = { createWritable: vi.fn(async () => {
    const staged: number[] = []
    return new WritableStream<Uint8Array>({
      write(chunk) { staged.push(...chunk) }, close() { disk = staged; closed++ }, abort() { aborted++ },
    })
  }) }
  return {picked, state:()=>({disk, closed, aborted})}
}
afterEach(()=>vi.unstubAllGlobals())

describe('read-only HTTP transfer admission and verified destination', () => {
  it('honours Retry-After on the first 429 before receiving or opening any destination', async () => {
    const times: number[] = [], dst=destination()
    vi.stubGlobal('fetch', vi.fn(async () => {
      times.push(performance.now())
      expect(dst.picked.createWritable).not.toHaveBeenCalled()
      return times.length===1 ? limited('RATE_LIMITED','1') : file(data)
    }))
    await downloadRemoteFile(base, path, new AbortController().signal, ()=>{}, dst.picked)
    expect(times.length).toBe(2)
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(950)
    expect(dst.state()).toEqual({disk:[...data],closed:1,aborted:0})
  })

  it('retries the node’s exact SERVER_FILE_BUSY refusal on a read, not a transfer quota', async () => {
    const dst=destination()
    const fetch=vi.fn().mockResolvedValueOnce(limited('SERVER_FILE_BUSY')).mockResolvedValueOnce(file(data))
    vi.stubGlobal('fetch',fetch)
    await downloadRemoteFile(base,path,new AbortController().signal,()=>{},dst.picked)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(dst.state()).toEqual({disk:[...data],closed:1,aborted:0})
  })

  it('leaves long Retry-After and a transfer quota actionable, without writing or tight retries', async () => {
    for(const [code,hint] of [['RATE_LIMITED','900'],['TRANSFER_QUOTA','0']] as const){
      const dst=destination(), fetch=vi.fn(async()=>limited(code,hint))
      vi.stubGlobal('fetch',fetch)
      await expect(downloadRemoteFile(base,path,new AbortController().signal,()=>{},dst.picked)).rejects.toMatchObject({status:429,code,requestId:'fixture-id'})
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(dst.picked.createWritable).not.toHaveBeenCalled()
      expect(dst.state().disk).toEqual([19,72])
    }
  })

  it('distinguishes a genuine zero-byte file from a nonempty snapshot that sent no bytes', async () => {
    const zero = new Uint8Array(0)
    for (const [response, valid] of [[file(zero), true],[file(zero,data.length,sum(data)),false]] as const) {
      vi.stubGlobal('fetch',vi.fn(async()=>response))
      const dst=destination(), task=downloadRemoteFile(base,path,new AbortController().signal,()=>{},dst.picked)
      if(valid){
        await task
        expect(dst.state()).toEqual({disk:[],closed:1,aborted:0})
      }else{
        await expect(task).rejects.toThrow()
        expect(dst.state()).toEqual({disk:[19,72],closed:0,aborted:1})
      }
    }
  })

  it('does not retry or publish bytes after access revocation',async()=>{
    const dst=destination(), fetch=vi.fn(async()=>Response.json({error:{code:'ACCESS_REVOKED'}},{status:403}))
    vi.stubGlobal('fetch',fetch)
    await expect(downloadRemoteFile(base,path,new AbortController().signal,()=>{},dst.picked)).rejects.toMatchObject({status:403,code:'ACCESS_REVOKED'})
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(dst.picked.createWritable).not.toHaveBeenCalled()
  })
})
