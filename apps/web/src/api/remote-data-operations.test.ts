import { afterEach, describe, expect, it, vi } from 'vitest'
import { remoteDataMutation } from './remote-data-operations'

const base = '/nodes/alpha/servers/vanilla'
const parse = { parse: (value: unknown) => value }
const result = { backup: { id: 'snapshot' } }
const envelope = (id: string, state: 'running' | 'succeeded' | 'uncertain') => Response.json({
  operation: {
    id, kind: 'backup-create', state, processedBytes: state === 'running' ? 100 : 200,
    updatedAt: new Date().toISOString(), error: null, result: state === 'succeeded' ? result : null,
  },
})

const id = 'a6efa6ac-1558-441d-a967-1a70fde1241c'
const ticket = id + '.1.' + 'A'.repeat(43)
const reserve = () => Response.json({ id, ticket })

describe('remote data operation receipts', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it('only reads the same UUID after the mutation response is lost', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/data-operations/ticket')) {
        expect(init.body).toBe('{}')
        expect(new Headers(init.headers).get('content-type')).toBe('application/json')
        return reserve()
      }
      if (init.method === 'POST') {
        expect(new Headers(init.headers).get('idempotency-key')).toBe(id)
        expect(new Headers(init.headers).get('x-mms-data-ticket')).toBe(ticket)
        throw new TypeError('Connection lost after request')
      }
      expect(url).toBe(base + '/data-operations/' + id)
      return envelope(id, fetch.mock.calls.length < 4 ? 'running' : 'succeeded')
    })
    vi.stubGlobal('fetch', fetch)
    const assertion = expect(remoteDataMutation(base, '/backups', parse, { method: 'POST', body: '{}' })).resolves.toEqual(result)
    await vi.advanceTimersByTimeAsync(2100)
    await assertion
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['POST', 'POST', 'GET', 'GET'])
  })

  it('does not retry or report success for a receipt with an uncertain outcome', async () => {
    const fetch = vi.fn(async (url: string) => url.endsWith('/data-operations/ticket') ? reserve() : envelope(id, 'uncertain'))
    vi.stubGlobal('fetch', fetch)
    await expect(remoteDataMutation(base, '/backups', parse, { method: 'POST' })).rejects.toThrow('Check node operations')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
