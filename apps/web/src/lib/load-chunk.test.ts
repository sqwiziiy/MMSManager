import { describe, expect, it, vi } from 'vitest'
import { ChunkLoadError, loadChunk } from './load-chunk'

describe('application module loading', () => {
  it('passes through the resolved module', async () => {
    const module = { default: () => null }
    await expect(loadChunk(async () => module)).resolves.toBe(module)
  })

  it('identifies stale-hash and network import failures without retrying on its own', async () => {
    const cause = new TypeError('Failed to fetch dynamically imported module')
    const loader = vi.fn().mockRejectedValue(cause)
    const result = await loadChunk(loader).catch((error: unknown) => error)
    expect(result).toBeInstanceOf(ChunkLoadError)
    expect(result).toMatchObject({ cause })
    expect(loader).toHaveBeenCalledTimes(1)
  })
})
