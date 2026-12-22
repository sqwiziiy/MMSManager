import { describe, expect, it, vi } from 'vitest'
import { ServerProviderRegistry, type ServerProvider } from './provider.js'

describe('server provider dispatch', () => {
  function fixture() {
    const send = vi.fn<(id: string, actor: string, command: string) => Promise<void>>().mockResolvedValue(undefined)
    const bindings = new Map([['a', 'local'], ['b', 'test-console'], ['c', 'unknown']])
    const local: ServerProvider = { id: 'local', operations: { consoleWrite: { sendCommand: send } } }
    const otherSend = vi.fn<(id: string, actor: string, command: string) => Promise<void>>().mockResolvedValue(undefined)
    const consoleOnly: ServerProvider = { id: 'test-console', operations: { consoleWrite: { sendCommand: otherSend } } }
    return { registry: new ServerProviderRegistry(id => bindings.get(id), [local, consoleOnly]), bindings, send, otherSend, local }
  }

  it('dispatches each stored binding to its own port without losing the target or actor', async () => {
    const { registry, bindings, send, otherSend } = fixture()
    expect(registry.describe('b')).toEqual({ id: 'test-console', capabilities: ['consoleWrite'] })
    await registry.call('a', 'consoleWrite', 'sendCommand', 'alex', 'list')
    await registry.call('b', 'consoleWrite', 'sendCommand', 'max', 'list')
    expect(send.mock.calls).toEqual([['a', 'alex', 'list']])
    expect(otherSend.mock.calls).toEqual([['b', 'max', 'list']])
    bindings.set('a', 'test-console')
    await registry.call('a', 'consoleWrite', 'sendCommand', 'alex', 'list')
    expect(otherSend).toHaveBeenLastCalledWith('a', 'alex', 'list')
  })

  it('never falls back to local for unknown owners, missing registrations or unsupported capabilities', async () => {
    const { registry, send, otherSend } = fixture()
    await expect(registry.call('absent', 'consoleWrite', 'sendCommand', 'u', 'list')).rejects.toMatchObject({ code: 'SERVER_NOT_FOUND' })
    await expect(registry.call('c', 'consoleWrite', 'sendCommand', 'u', 'list')).rejects.toMatchObject({ code: 'SERVER_PROVIDER_UNAVAILABLE' })
    await expect(registry.call('b', 'lifecycle', 'start', 'u')).rejects.toMatchObject({ code: 'PROVIDER_CAPABILITY_UNSUPPORTED' })
    expect(send).not.toHaveBeenCalled(); expect(otherSend).not.toHaveBeenCalled()
  })

  it('rejects invalid and duplicate provider registrations at composition time', () => {
    const { local } = fixture()
    expect(() => new ServerProviderRegistry(() => 'local', [local, local])).toThrow('duplicate')
    expect(() => new ServerProviderRegistry(() => undefined, [{ id: 'invalid id', operations: {} }])).toThrow('Invalid')
  })
})

it('requires both a live agent capability and a node-owned server before sending file requests', async()=>{
  const {agentFilePort}=await import('./agent.js')
  const send=vi.fn(async()=>({entries:[]}))
  const port=agentFilePort(node=>node==='A', (node,server)=>node==='A' && server==='same-id',send)
  await expect(port.call('B','same-id','admin','list',{})).rejects.toMatchObject({code:'REMOTE_FILES_OFFLINE'})
  await expect(port.call('A','absent','admin','read',{path:'notes.txt'})).rejects.toMatchObject({code:'REMOTE_SERVER_NOT_FOUND'})
  expect(send).not.toHaveBeenCalled();await port.call('A','same-id','admin','list',{})
  expect(send).toHaveBeenCalledWith('A','same-id','admin','list',{})
})
