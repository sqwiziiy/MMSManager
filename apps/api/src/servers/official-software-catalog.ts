import type { InstallCatalog, InstallSoftware, ServerInstallRequest } from '@mmsmanager/shared'
import { forgeGameVersions, forgeLoaderVersions, neoForgeLoaderVersions, neoForgeMinecraftVersion, parseForgePromotions, parseMavenMetadata } from './loader-catalog.js'
import { fabricInstallerChoices, fabricLoaderChoices, fabricLoaderJavaMajors, paperBuilds, validGameId, versionChannel } from './provider-catalog.js'
import { isExperimentalLoaderVersion } from './loader-catalog.js'

const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'
const FABRIC_META = 'https://meta.fabricmc.net/v2'
const PAPER_API = 'https://fill.papermc.io/v3'
const FORGE_PROMOTIONS = 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json'
const FORGE_MAVEN = 'https://maven.minecraftforge.net/net/minecraftforge/forge'
const NEOFORGE_MAVEN = 'https://maven.neoforged.net/releases/net/neoforged'
export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024
export const REDIRECT_LIMIT = 3

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>
export type Artifact = {
  provider: string
  url: string
  expectedSize: number | null
  checksumType: 'sha1' | 'sha256' | null
  checksum: string | null
  javaMajor: number
  loaderInstaller: boolean
}

export class ServerInstallError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | null { return typeof value === 'string' && value.length > 0 ? value : null }
function positiveInteger(value: unknown): number | null { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null }
export function checkDomain(url: string, allowed: string[]): URL {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new ServerInstallError('PROVIDER_URL_INVALID', 'The provider returned an invalid download URL.') }
  if (parsed.protocol !== 'https:' || !allowed.includes(parsed.hostname) || parsed.username || parsed.password || parsed.port) {
    throw new ServerInstallError('PROVIDER_URL_REJECTED', 'The provider returned a URL outside its official HTTPS download hosts.')
  }
  return parsed
}

/** Read-only official metadata client for the panel and for node-side installation.
 * No game registry, credentials, writable directories or Java process handles belong here.
 */
export class OfficialSoftwareCatalog {
  protected readonly fetchImpl: FetchLike
  protected readonly now: () => number
  private readonly env: NodeJS.ProcessEnv

  constructor(options: { fetch?: FetchLike; now?: () => number; env?: NodeJS.ProcessEnv } = {}) {
    this.fetchImpl = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.env = options.env ?? process.env
  }

  private parseProvider<T>(parse: () => T): T {
    try { return parse() }
    catch (error) {
      if (error instanceof ServerInstallError) throw error
      throw new ServerInstallError('PROVIDER_METADATA_INVALID', error instanceof Error ? error.message : 'Official provider metadata is invalid.')
    }
  }

  private readonly catalogCache = new Map<string, { expires: number; value: Promise<InstallCatalog> }>()

  async catalog(software: InstallSoftware, version?: string, verifyLoader?: string, verifyInstaller?: string): Promise<InstallCatalog> {
    if (version && !validGameId(version)) throw new ServerInstallError('VERSION_UNAVAILABLE', 'Invalid Minecraft version identifier.')
    if (verifyLoader && (!version || !(['forge', 'neoforge'].includes(software) || (software === 'fabric' && verifyInstaller)))) throw new ServerInstallError('BUILD_UNAVAILABLE', 'Choose a supported loader and Minecraft version.')
    if (verifyInstaller && (software !== 'fabric' || !version || !verifyLoader)) throw new ServerInstallError('BUILD_UNAVAILABLE', 'Choose a Fabric loader and installer.')
    const key = `${software}:${version ?? ''}:${verifyLoader ?? ''}:${verifyInstaller ?? ''}`
    const cached = this.catalogCache.get(key)
    if (cached && cached.expires > this.now()) return cached.value
    if (this.catalogCache.size >= 80) this.catalogCache.delete(this.catalogCache.keys().next().value!)
    const value = this.loadCatalog(software, version).then(async (catalog) => {
      if (!verifyLoader) return catalog
      if (!version || catalog.unavailableReason
        || ![...catalog.loaders, ...catalog.experimentalLoaders].includes(verifyLoader)) {
        throw new ServerInstallError('BUILD_UNAVAILABLE', 'The selected loader is not published for this Minecraft version.')
      }
      const artifact = await this.resolveArtifact({ software, version, loaderVersion: verifyLoader, installerVersion: verifyInstaller, experimentalAcknowledged: true })
      if (software === 'fabric') await this.verifyFabricCombination(artifact.url)
      return { ...catalog, verifiedLoader: verifyLoader, ...(verifyInstaller ? { verifiedInstaller: verifyInstaller } : {}) }
    }).catch((error: unknown) => {
      if (this.catalogCache.get(key)?.value === value) this.catalogCache.delete(key)
      throw error
    })
    this.catalogCache.set(key, { expires: this.now() + 30_000, value })
    return value
  }

  private async loadCatalog(software: InstallSoftware, version?: string): Promise<InstallCatalog> {
    let versions: string[] = []
    let channels: Record<string, 'release' | 'snapshot' | 'prerelease' | 'rc'> = {}
    let loaders: string[] = []
    let experimentalLoaders: string[] = []
    let installers: string[] = []
    let experimentalInstallers: string[] = []
    let builds: number[] = []
    let paperChannels: string[] = []
    const loaderLabels: NonNullable<InstallCatalog['loaderLabels']> = {}
    let loaderJavaMajors: Record<string, number> = {}
    let unavailableReason: InstallCatalog['unavailableReason'] = null
    if (software === 'fabric') {
      const [games, installerData] = await Promise.all([
        this.getJson(`${FABRIC_META}/versions/game`, ['meta.fabricmc.net']),
        this.getJson(`${FABRIC_META}/versions/installer`, ['meta.fabricmc.net']),
      ])
      if (!Array.isArray(games)) throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Fabric returned an invalid game catalog.')
      for (const entry of games) {
        if (!isRecord(entry) || !validGameId(entry['version']) || typeof entry['stable'] !== 'boolean') continue
        const id = entry['version']
        if (!channels[id]) { versions.push(id); channels[id] = versionChannel(id, entry['stable']) }
      }
      const choices = this.parseProvider(() => fabricInstallerChoices(installerData))
      installers = choices.stable
      experimentalInstallers = choices.experimental
    } else if (software === 'paper') {
      const project = await this.getJson(`${PAPER_API}/projects/paper`, ['fill.papermc.io'], this.paperUserAgent())
      const map = isRecord(project) && isRecord(project['versions']) ? project['versions'] : null
      if (!map) throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Paper returned an invalid project catalog.')
      versions = [...new Set(Object.values(map).flatMap((value) => Array.isArray(value) ? value.filter(validGameId) : []))]
      channels = Object.fromEntries(versions.map((id) => [id, versionChannel(id, !/(?:^|[-.])(?:pre|rc|snapshot)/i.test(id))]))
    } else {
      const manifest = await this.getJson(MANIFEST_URL, ['piston-meta.mojang.com'])
      const entries = this.gameEntries(manifest, software === 'vanilla')
      versions = entries.map((entry) => entry.id)
      channels = Object.fromEntries(entries.map((entry) => [entry.id, versionChannel(entry.id, entry.type === 'release')]))
      if (software === 'forge') {
        const [promotionsJson, metadata] = await Promise.all([
          this.getJson(FORGE_PROMOTIONS, ['files.minecraftforge.net']),
          this.getText(`${FORGE_MAVEN}/maven-metadata.xml`, ['maven.minecraftforge.net']),
        ])
        const promotions = this.parseProvider(() => parseForgePromotions(promotionsJson))
        const published = this.parseProvider(() => parseMavenMetadata(metadata))
        versions = forgeGameVersions(versions, promotions, published)
        if (version && versions.includes(version)) {
          const choices = forgeLoaderVersions(version, promotions, published)
          loaders = choices.stable
          experimentalLoaders = choices.experimental
          Object.assign(loaderLabels, Object.fromEntries([...loaders, ...experimentalLoaders].map((id) => [id, {
            recommended: promotions[`${version}-recommended`] === id, latest: promotions[`${version}-latest`] === id,
          }])))
        }
      } else if (software === 'neoforge') {
        const [modern, legacy] = await Promise.all([
          this.getText(`${NEOFORGE_MAVEN}/neoforge/maven-metadata.xml`, ['maven.neoforged.net']),
          this.getText(`${NEOFORGE_MAVEN}/forge/maven-metadata.xml`, ['maven.neoforged.net']),
        ])
        const modernVersions = this.parseProvider(() => parseMavenMetadata(modern))
        const legacyVersions = this.parseProvider(() => parseMavenMetadata(legacy))
        const releases = versions
        const supported = new Set([...modernVersions, ...legacyVersions].flatMap((id) => {
          const match = neoForgeMinecraftVersion(id, releases)
          return match ? [match] : []
        }))
        versions = releases.filter((id) => supported.has(id))
        if (version && versions.includes(version)) {
          const choices = neoForgeLoaderVersions(version, modernVersions, legacyVersions, releases)
          loaders = choices.stable
          experimentalLoaders = choices.experimental
        }
      }
    }
    let requiredJavaMajor: number | null = null
    if (version) {
      if (!versions.includes(version)) unavailableReason = 'version-unavailable'
      else {
        try {
          const metadata = await this.mojangVersion(version)
          const java = isRecord(metadata['javaVersion']) ? metadata['javaVersion'] : null
          requiredJavaMajor = java ? positiveInteger(java['majorVersion']) : null
          if (!requiredJavaMajor) unavailableReason = 'java-unknown'
          if (software === 'vanilla') {
            const downloads = isRecord(metadata['downloads']) ? metadata['downloads'] : null
            const server = downloads && isRecord(downloads['server']) ? downloads['server'] : null
            if (!server || !stringValue(server['url']) || !/^[a-f0-9]{40}$/i.test(stringValue(server['sha1']) ?? '')) unavailableReason = 'version-unavailable'
          }
        } catch (error) {
          if (error instanceof ServerInstallError && error.code === 'VERSION_UNAVAILABLE') unavailableReason = 'version-unavailable'
          else throw error
        }
        if (!unavailableReason && software === 'fabric') {
          try {
            const data = await this.getJson(`${FABRIC_META}/versions/loader/${encodeURIComponent(version)}`, ['meta.fabricmc.net'])
            const choices = this.parseProvider(() => fabricLoaderChoices(data, version))
            loaders = choices.stable
            experimentalLoaders = choices.experimental
            loaderJavaMajors = fabricLoaderJavaMajors(data, version)
          } catch (error) {
            if (!(error instanceof ServerInstallError && ['PROVIDER_UNAVAILABLE', 'PROVIDER_NOT_FOUND'].includes(error.code) && /HTTP (400|404)/.test(error.message))) throw error
          }
          if (!loaders.length && !experimentalLoaders.length) unavailableReason = 'no-loader'
          else if (!installers.length && !experimentalInstallers.length) unavailableReason = 'no-installer'
        }
        if (!unavailableReason && software === 'paper') {
          try {
            const data = await this.getJson(`${PAPER_API}/projects/paper/versions/${encodeURIComponent(version)}/builds`, ['fill.papermc.io'], this.paperUserAgent())
            paperChannels = Array.isArray(data) ? [...new Set(data.flatMap((entry) => isRecord(entry) && typeof entry['channel'] === 'string' && /^[A-Z_]{1,40}$/.test(entry['channel']) ? [entry['channel']] : []))] : []
            builds = this.parseProvider(() => paperBuilds(data, version)).map((build) => build.id)
            if (!builds.length) unavailableReason = 'no-stable-build'
          } catch (error) {
            if (error instanceof ServerInstallError && error.code === 'PROVIDER_NOT_FOUND') unavailableReason = 'version-unavailable'
            else throw error
          }
        }
        if (!unavailableReason && (software === 'forge' || software === 'neoforge') && !loaders.length && !experimentalLoaders.length) unavailableReason = 'no-loader'
      }
    }
    if (versions.length > 1000 || loaders.length > 5000 || experimentalLoaders.length > 5000 || builds.length > 5000 || installers.length > 5000 || experimentalInstallers.length > 5000) {
      throw new ServerInstallError('PROVIDER_METADATA_TOO_LARGE', 'The official catalog exceeds the supported response limit.')
    }
    return {
      software, versions, loaders, experimentalLoaders, builds, installerVersion: installers[0] ?? null, requiredJavaMajor,
      versionChannels: channels, loaderLabels, loaderJavaMajors, installerVersions: installers, experimentalInstallers, paperChannels, unavailableReason,
    }
  }

  async minecraftVersionForLoader(software: 'forge' | 'neoforge', loaderVersion: string): Promise<string | null> {
    const manifest = await this.getJson(MANIFEST_URL, ['piston-meta.mojang.com'])
    const releases = this.releaseVersions(manifest)
    if (software === 'forge') {
      const metadata = parseMavenMetadata(await this.getText(`${FORGE_MAVEN}/maven-metadata.xml`, ['maven.minecraftforge.net']))
      const matches = releases.filter((version) => metadata.includes(`${version}-${loaderVersion}`) || (loaderVersion.startsWith(`${version}-`) && metadata.includes(loaderVersion)))
      return matches.length === 1 ? matches[0]! : null
    }
    const [modern, legacy] = await Promise.all([
      this.getText(`${NEOFORGE_MAVEN}/neoforge/maven-metadata.xml`, ['maven.neoforged.net']),
      this.getText(`${NEOFORGE_MAVEN}/forge/maven-metadata.xml`, ['maven.neoforged.net']),
    ])
    const published = new Set([...this.parseProvider(() => parseMavenMetadata(modern)), ...this.parseProvider(() => parseMavenMetadata(legacy))])
    return published.has(loaderVersion) ? neoForgeMinecraftVersion(loaderVersion, releases) : null
  }

  async requiredJavaForVersion(version: string): Promise<number> { return this.requiredJavaMajor(version) }

  protected async resolveArtifact(input: Pick<ServerInstallRequest, 'software' | 'version' | 'loaderVersion' | 'installerVersion' | 'paperBuild' | 'experimentalAcknowledged'>, signal?: AbortSignal): Promise<Artifact> {
    let provider: string
    let url: string
    let expectedSize: number | null = null
    let checksumType: 'sha1' | 'sha256' | null = null
    let checksum: string | null = null
    let loaderJavaMajor: number | null = null
    if (input.software === 'vanilla') {
      provider = 'Mojang'
      const metadata = await this.mojangVersion(input.version, signal)
      const downloads = isRecord(metadata['downloads']) ? metadata['downloads'] : null
      const server = downloads && isRecord(downloads['server']) ? downloads['server'] : null
      url = stringValue(server?.['url']) ?? ''
      expectedSize = positiveInteger(server?.['size'])
      checksum = stringValue(server?.['sha1'])?.toLowerCase() ?? null
      checksumType = checksum ? 'sha1' : null
      if (!checksum || !/^[a-f0-9]{40}$/.test(checksum)) throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Mojang metadata did not include a valid server SHA-1 checksum.')
      checkDomain(url, ['piston-data.mojang.com', 'launcher.mojang.com'])
    } else if (input.software === 'fabric') {
      provider = 'Fabric Meta'
      const [games, loaders, installers] = await Promise.all([
        this.getJson(`${FABRIC_META}/versions/game`, ['meta.fabricmc.net'], undefined, signal),
        this.getJson(`${FABRIC_META}/versions/loader/${encodeURIComponent(input.version)}`, ['meta.fabricmc.net'], undefined, signal),
        this.getJson(`${FABRIC_META}/versions/installer`, ['meta.fabricmc.net'], undefined, signal),
      ])
      if (!Array.isArray(games) || !games.some((entry) => isRecord(entry) && entry['version'] === input.version)) {
        throw new ServerInstallError('VERSION_UNAVAILABLE', 'The selected Minecraft version is not published by Fabric.')
      }
      const loaderChoices = this.parseProvider(() => fabricLoaderChoices(loaders, input.version))
      const installerChoices = this.parseProvider(() => fabricInstallerChoices(installers))
      loaderJavaMajor = fabricLoaderJavaMajors(loaders, input.version)[input.loaderVersion ?? ''] ?? null
      const stable = loaderChoices.stable.includes(input.loaderVersion ?? '') && installerChoices.stable.includes(input.installerVersion ?? '')
      const available = [...loaderChoices.stable, ...loaderChoices.experimental].includes(input.loaderVersion ?? '')
        && [...installerChoices.stable, ...installerChoices.experimental].includes(input.installerVersion ?? '')
      if (!available) throw new ServerInstallError('BUILD_UNAVAILABLE', 'The selected Fabric loader or installer is no longer available.')
      if (!loaderJavaMajor) throw new ServerInstallError('JAVA_REQUIREMENT_UNKNOWN', 'Fabric does not declare a Java requirement for this loader.')
      if (!stable && input.experimentalAcknowledged !== true) throw new ServerInstallError('EXPERIMENTAL_ACK_REQUIRED', 'Experimental Fabric versions require explicit acknowledgment.')
      url = `${FABRIC_META}/versions/loader/${encodeURIComponent(input.version)}/${encodeURIComponent(input.loaderVersion!)}/${encodeURIComponent(input.installerVersion!)}/server/jar`
      checkDomain(url, ['meta.fabricmc.net'])
    } else if (input.software === 'paper') {
      provider = 'PaperMC Downloads Service v3'
      const builds = await this.getJson(`${PAPER_API}/projects/paper/versions/${encodeURIComponent(input.version)}/builds`, ['fill.papermc.io'], this.paperUserAgent(), signal)
      const build = this.parseProvider(() => paperBuilds(builds, input.version)).find((entry) => entry.id === input.paperBuild)
      if (!build) throw new ServerInstallError('BUILD_UNAVAILABLE', 'The selected stable Paper build with a valid SHA-256 is unavailable.')
      url = build.url
      expectedSize = build.size
      checksum = build.sha256
      checksumType = 'sha256'
      checkDomain(url, ['fill-data.papermc.io', 'fill.papermc.io'])
    } else {
      const loaderVersion = input.loaderVersion
      if (!loaderVersion) throw new ServerInstallError('BUILD_UNAVAILABLE', 'Choose an official loader version before installation.')
      if (isExperimentalLoaderVersion(loaderVersion) && input.experimentalAcknowledged !== true) {
        throw new ServerInstallError('EXPERIMENTAL_ACK_REQUIRED', 'Experimental loader versions require explicit acknowledgment.')
      }
      const isForge = input.software === 'forge'
      const legacyNeoForge = input.software === 'neoforge' && loaderVersion.startsWith('1.20.1-')
      const providerHosts = isForge ? ['maven.minecraftforge.net'] : ['maven.neoforged.net']
      const group = isForge ? 'forge' : legacyNeoForge ? 'forge' : 'neoforge'
      const metadata = parseMavenMetadata(await this.getText(`${isForge ? FORGE_MAVEN : `${NEOFORGE_MAVEN}/${group}`}/maven-metadata.xml`, providerHosts, signal))
      let coordinateVersion: string
      let artifactDirectory: string
      let artifactName: string
      if (isForge) {
        coordinateVersion = `${input.version}-${loaderVersion}`
        artifactDirectory = `${FORGE_MAVEN}/${coordinateVersion}`
        artifactName = `forge-${coordinateVersion}-installer.jar`
        provider = 'MinecraftForge Maven'
      } else if (legacyNeoForge) {
        coordinateVersion = loaderVersion
        artifactDirectory = `${NEOFORGE_MAVEN}/forge/${coordinateVersion}`
        artifactName = `forge-${coordinateVersion}-installer.jar`
        provider = 'NeoForged Maven'
      } else {
        coordinateVersion = loaderVersion
        artifactDirectory = `${NEOFORGE_MAVEN}/neoforge/${coordinateVersion}`
        artifactName = `neoforge-${coordinateVersion}-installer.jar`
        provider = 'NeoForged Maven'
      }
      if (!isForge) {
        const manifest = await this.getJson(MANIFEST_URL, ['piston-meta.mojang.com'], undefined, signal)
        if (neoForgeMinecraftVersion(coordinateVersion, this.releaseVersions(manifest)) !== input.version) {
          throw new ServerInstallError('BUILD_UNAVAILABLE', 'The selected NeoForge build does not match this Minecraft version.')
        }
      }
      if (!metadata.includes(coordinateVersion)) throw new ServerInstallError('BUILD_UNAVAILABLE', 'The selected loader build is no longer published in the official Maven metadata.')
      url = `${artifactDirectory}/${artifactName}`
      checkDomain(url, providerHosts)
      let sha256Missing = false
      try {
        const sidecar = await this.getText(`${url}.sha256`, providerHosts, signal)
        const published = sidecar.trim().match(/^([a-f0-9]{64})(?:\s+.*)?$/i)?.[1]?.toLowerCase()
        if (!published) throw new ServerInstallError('PROVIDER_CHECKSUM_INVALID', 'The official installer SHA-256 checksum file is malformed; installation was blocked.')
        checksum = published
        checksumType = 'sha256'
      } catch (error) {
        if (error instanceof ServerInstallError && error.code === 'PROVIDER_NOT_FOUND') sha256Missing = true
        else throw error
      }
      if (sha256Missing) {
        try {
          const sidecar = await this.getText(`${url}.sha1`, providerHosts, signal)
          const published = sidecar.trim().match(/^([a-f0-9]{40})(?:\s+.*)?$/i)?.[1]?.toLowerCase()
          if (!published) throw new ServerInstallError('PROVIDER_CHECKSUM_INVALID', 'The official installer SHA-1 checksum file is malformed; installation was blocked.')
          checksum = published
          checksumType = 'sha1'
        } catch (error) {
          if (!(error instanceof ServerInstallError) || error.code !== 'PROVIDER_NOT_FOUND') throw error
        }
      }
      if (!checksum) throw new ServerInstallError('PROVIDER_CHECKSUM_MISSING', 'The official installer has no usable upstream SHA-256 or SHA-1 checksum; the installation was blocked.')
    }
    if (expectedSize !== null && expectedSize > MAX_ARTIFACT_BYTES) throw new ServerInstallError('ARTIFACT_TOO_LARGE', 'The official provider artifact exceeds the 256 MiB installation limit.')
    const gameJavaMajor = await this.requiredJavaMajor(input.version, signal)
    const javaMajor = Math.max(gameJavaMajor, loaderJavaMajor ?? 0)
    return { provider, url, expectedSize, checksumType, checksum, javaMajor, loaderInstaller: input.software === 'forge' || input.software === 'neoforge' }
  }

  private async requiredJavaMajor(version: string, signal?: AbortSignal): Promise<number> {
    const metadata = await this.mojangVersion(version, signal)
    const javaVersion = isRecord(metadata['javaVersion']) ? metadata['javaVersion'] : null
    const major = javaVersion ? positiveInteger(javaVersion['majorVersion']) : null
    if (!major) throw new ServerInstallError('JAVA_REQUIREMENT_UNKNOWN', `Mojang metadata does not declare the Java requirement for Minecraft ${version}; installation is blocked until compatibility can be verified.`)
    return major
  }

  private gameEntries(manifest: unknown, snapshots = true): { id: string; type: 'release' | 'snapshot' }[] {
    if (!isRecord(manifest) || !Array.isArray(manifest['versions'])) throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Mojang returned an invalid version manifest.')
    return manifest['versions'].flatMap((entry) => {
      if (!isRecord(entry) || !validGameId(entry['id']) || (entry['type'] !== 'release' && !(snapshots && entry['type'] === 'snapshot'))) return []
      return [{ id: entry['id'], type: entry['type'] as 'release' | 'snapshot' }]
    })
  }

  private async mojangVersion(version: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!validGameId(version)) throw new ServerInstallError('VERSION_UNAVAILABLE', 'Invalid Minecraft version identifier.')
    const manifest = await this.getJson(MANIFEST_URL, ['piston-meta.mojang.com'], undefined, signal)
    const versions = isRecord(manifest) && Array.isArray(manifest['versions']) ? manifest['versions'] : []
    const record = versions.find((item) => isRecord(item) && item['id'] === version && (item['type'] === 'release' || item['type'] === 'snapshot'))
    const metadataUrl = isRecord(record) ? stringValue(record['url']) : null
    if (!metadataUrl) throw new ServerInstallError('VERSION_UNAVAILABLE', `Minecraft ${version} is not available in the official Mojang manifest.`)
    checkDomain(metadataUrl, ['piston-meta.mojang.com', 'launchermeta.mojang.com'])
    const metadata = await this.getJson(metadataUrl, ['piston-meta.mojang.com', 'launchermeta.mojang.com'], undefined, signal)
    if (!isRecord(metadata) || metadata['id'] !== version) throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Mojang returned invalid version metadata.')
    return metadata
  }

  private releaseVersions(manifest: unknown): string[] { return this.gameEntries(manifest, false).map((entry) => entry.id) }

  private async verifyFabricCombination(url: string): Promise<void> {
    let current = url
    for (let redirects = 0; redirects <= REDIRECT_LIMIT; redirects += 1) {
      checkDomain(current, ['meta.fabricmc.net'])
      const response = await this.fetchMetadata(current, { method: 'HEAD', headers: { Accept: 'application/java-archive, application/octet-stream' }, signal: AbortSignal.timeout(15_000), redirect: 'manual' })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || redirects === REDIRECT_LIMIT) throw new ServerInstallError('PROVIDER_REDIRECT_REJECTED', 'The provider returned too many redirects.')
        current = new URL(location, current).toString()
        continue
      }
      if (response.status === 400 || response.status === 404) throw new ServerInstallError('BUILD_UNAVAILABLE', 'Fabric does not provide a server artifact for this game, loader and installer combination.')
      this.checkMetadataStatus(response)
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      if (!contentType.includes('application/java-archive') && !contentType.includes('application/octet-stream')) {
        throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Fabric did not confirm a server JAR for this combination.')
      }
      return
    }
    throw new ServerInstallError('PROVIDER_REDIRECT_REJECTED', 'The provider returned too many redirects.')
  }

  private async fetchMetadata(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    try { return await this.fetchImpl(url, init) }
    catch (error) {
      if (signal?.aborted) throw new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled.')
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new ServerInstallError('PROVIDER_TIMEOUT', 'The official provider did not respond before the timeout.')
      }
      throw new ServerInstallError('PROVIDER_UNAVAILABLE', 'The official provider could not be reached.')
    }
  }

  private async metadataBody(response: Response, signal?: AbortSignal): Promise<string> {
    const limit = 2 * 1024 * 1024
    const length = response.headers.get('content-length')
    if (length && Number(length) > limit) {
      await response.body?.cancel()
      throw new ServerInstallError('PROVIDER_METADATA_TOO_LARGE', 'Official provider metadata exceeded the 2 MiB limit.')
    }
    const reader = response.body?.getReader()
    if (!reader) return ''
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > limit) {
          await reader.cancel()
          throw new ServerInstallError('PROVIDER_METADATA_TOO_LARGE', 'Official provider metadata exceeded the 2 MiB limit.')
        }
        chunks.push(part.value)
      }
    } catch (error) {
      if (error instanceof ServerInstallError) throw error
      if (signal?.aborted) throw new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled.')
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw new ServerInstallError('PROVIDER_TIMEOUT', 'The official provider response timed out.')
      throw new ServerInstallError('PROVIDER_UNAVAILABLE', 'The official provider response could not be read.')
    } finally { reader.releaseLock() }
    return Buffer.concat(chunks).toString('utf8')
  }

  private checkMetadataStatus(response: Response): void {
    if (response.status === 404) throw new ServerInstallError('PROVIDER_NOT_FOUND', 'Official provider metadata returned HTTP 404.')
    if (response.status === 403) throw new ServerInstallError('PROVIDER_FORBIDDEN', 'Official provider metadata returned HTTP 403.')
    if (response.status === 429) throw new ServerInstallError('PROVIDER_RATE_LIMITED', 'Official provider metadata returned HTTP 429. Try again later.')
    if (!response.ok) throw new ServerInstallError('PROVIDER_UNAVAILABLE', `Official provider metadata returned HTTP ${response.status}.`)
  }

  private async getJson(url: string, allowedHosts: string[], userAgent = 'MMSManager/0.2.0', signal?: AbortSignal): Promise<unknown> {
    let current = url
    for (let redirects = 0; redirects <= REDIRECT_LIMIT; redirects += 1) {
      checkDomain(current, allowedHosts)
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
      const response = await this.fetchMetadata(current, { headers: { Accept: 'application/json', 'User-Agent': userAgent }, signal: requestSignal, redirect: 'manual' }, signal)
      if (signal?.aborted) throw new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled.')
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || redirects === REDIRECT_LIMIT) throw new ServerInstallError('PROVIDER_REDIRECT_REJECTED', 'The provider returned too many redirects.')
        current = new URL(location, current).toString()
        continue
      }
      this.checkMetadataStatus(response)
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      if (!contentType.includes('json')) throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Official provider metadata did not return JSON.')
      const body = await this.metadataBody(response, signal)
      try { return JSON.parse(body) as unknown } catch { throw new ServerInstallError('PROVIDER_METADATA_INVALID', 'Official provider metadata could not be parsed.') }
    }
    throw new ServerInstallError('PROVIDER_REDIRECT_REJECTED', 'The provider returned too many redirects.')
  }

  protected paperUserAgent(): string {
    const contact = this.env['MMSMANAGER_CONTACT_URL'] || 'https://github.com/sqwiziiy/MMSManager'
    if (!/^https:\/\//.test(contact) && !/^mailto:[^\s@]+@[^\s@]+$/.test(contact)) {
      throw new ServerInstallError('PAPER_CONTACT_REQUIRED', 'Paper downloads require MMSMANAGER_CONTACT_URL (HTTPS) or an email contact in the service configuration.')
    }
    return `MMSManager/0.2.0 (${contact})`
  }

  private async getText(url: string, allowedHosts: string[], signal?: AbortSignal): Promise<string> {
    let current = url
    for (let redirects = 0; redirects <= REDIRECT_LIMIT; redirects += 1) {
      checkDomain(current, allowedHosts)
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
      const response = await this.fetchMetadata(current, { headers: { Accept: 'application/xml, text/plain', 'User-Agent': 'MMSManager/0.2.0' }, signal: requestSignal, redirect: 'manual' }, signal)
      if (signal?.aborted) throw new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled.')
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || redirects === REDIRECT_LIMIT) throw new ServerInstallError('PROVIDER_REDIRECT_REJECTED', 'The provider returned too many redirects.')
        current = new URL(location, current).toString()
        continue
      }
      this.checkMetadataStatus(response)
      const body = await this.metadataBody(response, signal)
      return body
    }
    throw new ServerInstallError('PROVIDER_REDIRECT_REJECTED', 'The provider returned too many redirects.')
  }

}
