import { describe, expect, it } from 'vitest'
import { compareAgentVersions, releaseArchitecture } from './agent-update'

describe('agent update display semantics', () => {
  it('respects stable releases, numeric prerelease precedence, and build metadata', () => {
    expect(compareAgentVersions('0.1.0', '0.2.0')).toBe(-1)
    expect(compareAgentVersions('1.0.0-rc.2', '1.0.0-rc.10')).toBe(-1)
    expect(compareAgentVersions('1.0.0', '1.0.0-rc.10')).toBe(1)
    expect(compareAgentVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0)
    expect(compareAgentVersions('nightly', '1.0.0')).toBeNull()
  })
  it('does not silently map another architecture to x64', () => {
    expect(releaseArchitecture('x64')).toBe('x86_64')
    expect(releaseArchitecture('aarch64')).toBe('aarch64')
    expect(releaseArchitecture('ppc64')).toBeNull()
  })
})
