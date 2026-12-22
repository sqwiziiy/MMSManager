import { describe, expect, it } from 'vitest'
import { combineFleetCounts, remoteCount } from './remote-telemetry-summary'

describe('remote fleet observations', () => {
  it('distinguishes an empty online inventory from missing measurements', () => {
    expect(remoteCount(true, [], [], 'players')).toEqual({ count: 0, complete: true })
    expect(remoteCount(false, ['a'], [{ id: 'a', state: 'running', playersOnline: 12 }], 'players'))
      .toEqual({ count: null, complete: false })
  })
  it('adds only fresh known values and marks the result partial', () => {
    expect(combineFleetCounts([{ count: 2, complete: true }, { count: null, complete: false }]))
      .toEqual({ count: 2, complete: false })
    expect(remoteCount(true, ['a', 'b', 'c'], [
      { id: 'a', state: 'running', playersOnline: 5 },
      { id: 'b', state: 'external/unmanaged', playersOnline: null },
      { id: 'unrelated', state: 'running', playersOnline: 99 },
    ], 'players')).toEqual({ count: 5, complete: false })
  })
  it('does not count a transition as known stopped or a stale player number as current', () => {
    expect(remoteCount(true, ['a', 'b', 'c'], [
      { id: 'a', state: 'starting', playersOnline: null },
      { id: 'b', state: 'running', playersOnline: null },
      { id: 'c', state: 'crashed', playersOnline: 99 },
    ], 'running')).toEqual({ count: 1, complete: false })
  })
})
