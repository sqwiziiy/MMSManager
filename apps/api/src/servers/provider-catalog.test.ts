import { describe, expect, it } from 'vitest'
import { minecraftVersionIdSchema, serverInstallRequestSchema, serverSoftwareChangeRequestSchema, installCatalogQuerySchema } from '@mmsmanager/shared'
import { fabricInstallerChoices, fabricLoaderChoices, paperBuilds, versionChannel } from './provider-catalog.js'

describe('official provider metadata contracts', () => {
  it('accepts safe official snapshot and release IDs without accepting paths or URLs', () => {
    for (const id of ['1.21.4', '24w14a', '1.21.4-pre1', '26.4.1-rc-4', '26.4']) {
      expect(minecraftVersionIdSchema.safeParse(id).success).toBe(true)
      expect(installCatalogQuerySchema.safeParse({ software: 'vanilla', version: id }).success).toBe(true)
    }
    for (const id of ['../1.21', '1..21', '1.21/other', '1.21\\other', 'https://example.com', '1.21\n', '1.21.']) {
      expect(minecraftVersionIdSchema.safeParse(id).success).toBe(false)
    }
    expect(versionChannel('26.4.1-rc-4', false)).toBe('rc')
    expect(versionChannel('1.21.4-pre1', false)).toBe('prerelease')
    expect(versionChannel('24w14a', false)).toBe('snapshot')
  })

  it('retains actual Fabric stable and experimental options and rejects mismatched intermediary data', () => {
    const loader = (version: string, stable: boolean, game: string) => ({ loader: { version, stable }, intermediary: { version: game } })
    expect(fabricLoaderChoices([loader('0.20.1', true, '1.20.1'), loader('0.20.0', false, '1.20.1'), loader('0.19.0', true, '1.21')], '1.20.1'))
      .toEqual({ stable: ['0.20.1'], experimental: ['0.20.0'] })
    expect(fabricLoaderChoices([loader('0.20.1', true, '0.0.0')], '26.4.1-rc-4').stable).toEqual(['0.20.1'])
    expect(fabricInstallerChoices([{ version: '1.1.2', stable: true }, { version: '1.1.1', stable: false }]))
      .toEqual({ stable: ['1.1.2'], experimental: ['1.1.1'] })
    expect(() => fabricLoaderChoices({}, '1.20.1')).toThrow()
  })

  it('only offers stable Paper builds with a safe default artifact and SHA-256', () => {
    const server = { name: 'paper-1.21.4-232.jar', url: 'https://fill-data.papermc.io/file/paper.jar', size: 12, checksums: { sha256: 'a'.repeat(64) } }
    const build = (id: number, channel: string, artifact: unknown) => ({ id, channel, downloads: { 'server:default': artifact } })
    expect(paperBuilds([
      build(232, 'STABLE', server), build(233, 'ALPHA', server), build(234, 'STABLE', { ...server, name: 'paper-1.21.4-234.jar', checksums: { sha256: 'bad' } }),
      build(235, 'STABLE', { ...server, name: 'paper-1.21.4-235.jar', url: 'https://example.com/paper.jar' }), build(236, 'STABLE', null), build(237, 'STABLE', { ...server, name: 'paper-1.20.1-237.jar' }),
    ], '1.21.4')).toEqual([{ id: 232, url: server.url, size: 12, sha256: 'a'.repeat(64) }])
    expect(() => paperBuilds({ builds: [] }, '1.21.4')).toThrow()
  })

  it('requires an explicit Paper build and preserves strict request fields', () => {
    const input = { name: 'Test', directoryName: 'test', software: 'paper', version: '1.21.4', javaPath: '/test/java', minMemoryMb: 512, maxMemoryMb: 1024, port: 25565, eulaAccepted: false }
    expect(serverInstallRequestSchema.safeParse(input).success).toBe(false)
    expect(serverInstallRequestSchema.safeParse({ ...input, paperBuild: 232 }).success).toBe(true)
    expect(serverSoftwareChangeRequestSchema.safeParse({ software: 'paper', version: '1.21.4', confirmation: 'Test', compatibilityAcknowledged: true }).success).toBe(false)
    expect(serverInstallRequestSchema.safeParse({ ...input, paperBuild: 232, url: 'https://example.com' }).success).toBe(false)
  })
})
