import { minecraftVersionIdSchema } from '@mmsmanager/shared'

export function isProviderRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function versionChannel(id: string, stable: boolean): 'release' | 'snapshot' | 'prerelease' | 'rc' {
  if (stable) return 'release'
  if (/(?:^|[-.])rc(?:[-.\d]|$)/i.test(id)) return 'rc'
  if (/(?:^|[-.])pre(?:release)?(?:[-.\d]|$)/i.test(id)) return 'prerelease'
  return 'snapshot'
}

export function validGameId(value: unknown): value is string {
  return minecraftVersionIdSchema.safeParse(value).success
}

export function fabricLoaderChoices(value: unknown, game: string): { stable: string[]; experimental: string[] } {
  if (!Array.isArray(value)) throw new Error('Fabric returned an invalid loader catalog.')
  const stable: string[] = []
  const experimental: string[] = []
  for (const entry of value) {
    if (!isProviderRecord(entry) || !isProviderRecord(entry['loader']) || !isProviderRecord(entry['intermediary'])) continue
    const intermediary = entry['intermediary']['version']
    // Fabric uses 0.0.0 for games without a published intermediary mapping.
    if (intermediary !== game && intermediary !== '0.0.0') continue
    const loader = entry['loader']
    if (typeof loader['version'] !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/.test(loader['version']) || typeof loader['stable'] !== 'boolean') continue
    ;(loader['stable'] ? stable : experimental).push(loader['version'])
  }
  return { stable: [...new Set(stable)], experimental: [...new Set(experimental)] }
}

export function fabricLoaderJavaMajors(value: unknown, game: string): Record<string, number> {
  if (!Array.isArray(value)) return {}
  return Object.fromEntries(value.flatMap((entry) => {
    if (!isProviderRecord(entry) || !isProviderRecord(entry['loader']) || !isProviderRecord(entry['launcherMeta'])) return []
    if (!isProviderRecord(entry['intermediary']) || ![game, '0.0.0'].includes(String(entry['intermediary']['version']))) return []
    const id = entry['loader']['version']
    const major = entry['launcherMeta']['min_java_version']
    return typeof id === 'string' && typeof major === 'number' && Number.isSafeInteger(major) && major > 0 ? [[id, major]] : []
  }))
}

export function fabricInstallerChoices(value: unknown): { stable: string[]; experimental: string[] } {
  if (!Array.isArray(value)) throw new Error('Fabric returned an invalid installer catalog.')
  const stable: string[] = []
  const experimental: string[] = []
  for (const entry of value) {
    if (!isProviderRecord(entry) || typeof entry['version'] !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/.test(entry['version']) || typeof entry['stable'] !== 'boolean') continue
    ;(entry['stable'] ? stable : experimental).push(entry['version'])
  }
  return { stable: [...new Set(stable)], experimental: [...new Set(experimental)] }
}

export type PaperBuild = { id: number; url: string; size: number | null; sha256: string }

export function paperBuilds(value: unknown, version: string): PaperBuild[] {
  if (!Array.isArray(value)) throw new Error('Paper returned an invalid build catalog.')
  const result: PaperBuild[] = []
  for (const entry of value) {
    if (!isProviderRecord(entry) || entry['channel'] !== 'STABLE' || !Number.isSafeInteger(entry['id']) || Number(entry['id']) <= 0) continue
    const downloads = entry['downloads']
    const server = isProviderRecord(downloads) ? downloads['server:default'] : null
    if (!isProviderRecord(server) || server['name'] !== `paper-${version}-${entry['id']}.jar` || !isProviderRecord(server['checksums'])) continue
    const sha256 = server['checksums']['sha256']
    const url = server['url']
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256) || typeof url !== 'string') continue
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' || !['fill-data.papermc.io', 'fill.papermc.io'].includes(parsed.hostname) || parsed.port || parsed.username || parsed.password) continue
    } catch { continue }
    const size = typeof server['size'] === 'number' && Number.isSafeInteger(server['size']) && server['size'] > 0 ? server['size'] : null
    if (size !== null && size > 256 * 1024 * 1024) continue
    result.push({ id: Number(entry['id']), url, size, sha256: sha256.toLowerCase() })
  }
  return [...new Map(result.map((build) => [build.id, build])).values()]
}
