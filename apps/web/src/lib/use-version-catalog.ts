import { useEffect, useState } from 'react'
import type { InstallCatalog, InstallSoftware } from '@mmsmanager/shared'
import { getInstallCatalog } from '../api/servers'
import { currentLocale, translateText } from '../i18n/catalog'

type Selection = { software: InstallSoftware; version: string; loader: string; installer: string; build: number | null; acknowledged: boolean }
type Result = { key: string; data: InstallCatalog | null; error: string }
const tr = (value: string) => translateText(value, currentLocale())
const empty = (software: InstallSoftware, version = ''): Selection => ({ software, version, loader: '', installer: '', build: null, acknowledged: false })
const installers = (catalog: InstallCatalog | null) => catalog?.installerVersions ?? (catalog?.installerVersion ? [catalog.installerVersion] : [])
const chooseGame = (catalog: InstallCatalog) => catalog.versions.find((id) => !catalog.versionChannels || catalog.versionChannels[id] === 'release') ?? catalog.versions[0] ?? ''

/** Each response belongs to a software/version key. Changing either immediately invalidates its dependants. */
export function useVersionCatalog(software: InstallSoftware, initialVersion = '', enabled = true) {
  const [selection, setSelection] = useState<Selection>(() => empty(software, initialVersion))
  const [base, setBase] = useState<Result | null>(null)
  const [detail, setDetail] = useState<Result | null>(null)
  const [verification, setVerification] = useState<Result | null>(null)
  const [attempt, setAttempt] = useState(0)
  const baseKey = `${software}:${attempt}`
  const catalog = base?.key === baseKey ? base.data : null
  const version = selection.software === software ? selection.version : ''
  const detailKey = `${baseKey}:${version}`
  const versionCatalog = detail?.key === detailKey ? detail.data : null

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    void getInstallCatalog(software, undefined, controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setBase({ key: baseKey, data, error: '' })
      setSelection((current) => current.software === software && data.versions.includes(current.version)
        ? current : empty(software, chooseGame(data)))
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setBase({ key: baseKey, data: null, error: error instanceof Error ? error.message : tr('Official version information could not be loaded.') })
    })
    return () => controller.abort()
  }, [software, baseKey, enabled])

  useEffect(() => {
    if (!enabled || !catalog || !version || !catalog.versions.includes(version)) return
    const controller = new AbortController()
    void getInstallCatalog(software, version, controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setDetail({ key: detailKey, data, error: '' })
      setSelection((current) => {
        if (current.software !== software || current.version !== version) return current
        const allLoaders = [...data.loaders, ...data.experimentalLoaders]
        const allInstallers = [...installers(data), ...(data.experimentalInstallers ?? [])]
        return { ...current,
          loader: allLoaders.includes(current.loader) ? current.loader : data.loaders[0] ?? '',
          installer: allInstallers.includes(current.installer) ? current.installer : installers(data)[0] ?? '',
          build: current.build && data.builds.includes(current.build) ? current.build : data.builds[0] ?? null,
        }
      })
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setDetail({ key: detailKey, data: null, error: error instanceof Error ? error.message : tr('Official version information could not be loaded.') })
    })
    return () => controller.abort()
  }, [software, version, catalog, detailKey, enabled])

  const nativeLoader = software === 'forge' || software === 'neoforge'
  const selectedLoader = selection.software === software ? selection.loader : ''
  const selectedInstaller = software === 'fabric' && selection.software === software ? selection.installer : ''
  const needsVerification = nativeLoader || software === 'fabric'
  const verificationKey = `${detailKey}:${selectedLoader}:${selectedInstaller}`
  const verified = verification?.key === verificationKey ? verification : null
  useEffect(() => {
    if (!enabled || !needsVerification || !versionCatalog || !selectedLoader || (software === 'fabric' && !selectedInstaller) || versionCatalog.unavailableReason) return
    const controller = new AbortController()
    void getInstallCatalog(software, version, controller.signal, selectedLoader, selectedInstaller || undefined).then((data) => {
      if (!controller.signal.aborted) setVerification({ key: verificationKey, data,
        error: data.verifiedLoader === selectedLoader && (!selectedInstaller || data.verifiedInstaller === selectedInstaller) ? '' : tr('The selected official installer could not be verified.') })
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setVerification({ key: verificationKey, data: null, error: error instanceof Error ? error.message : tr('Official version information could not be loaded.') })
    })
    return () => controller.abort()
  }, [enabled, needsVerification, software, version, versionCatalog, selectedLoader, selectedInstaller, verificationKey])

  const update = (patch: Partial<Selection>) => setSelection((current) => ({ ...current, ...patch }))
  const experimental = Boolean(versionCatalog && (
    versionCatalog.experimentalLoaders.includes(selection.loader) || versionCatalog.experimentalInstallers?.includes(selection.installer)
  ))
  const needsLoader = ['fabric', 'forge', 'neoforge'].includes(software)
  const loaderValid = Boolean(versionCatalog && [...versionCatalog.loaders, ...versionCatalog.experimentalLoaders].includes(selection.loader))
  const installerValid = Boolean(versionCatalog && [...installers(versionCatalog), ...(versionCatalog.experimentalInstallers ?? [])].includes(selection.installer))
  const loaderJava = versionCatalog?.loaderJavaMajors?.[selection.loader] ?? null
  const requiredJavaMajor = versionCatalog?.requiredJavaMajor
    ? Math.max(versionCatalog.requiredJavaMajor, loaderJava ?? 0) : null
  const javaUnknown = Boolean(software === 'fabric' && selection.loader && versionCatalog?.loaderJavaMajors && !loaderJava)
  const buildValid = Boolean(versionCatalog && selection.build && versionCatalog.builds.includes(selection.build))
  const error = (base?.key === baseKey ? base.error : '') || (detail?.key === detailKey ? detail.error : '') || verified?.error || ''
  const verifying = Boolean(needsVerification && selectedLoader && (software !== 'fabric' || selectedInstaller) && versionCatalog && !versionCatalog.unavailableReason && !verified)
  const loading = enabled && !error && (!catalog || Boolean(version && !versionCatalog) || verifying)
  const ready = Boolean(enabled && catalog && version && versionCatalog?.requiredJavaMajor && !versionCatalog.unavailableReason && !loading && !error
    && (!needsVerification || (verified?.data?.verifiedLoader === selectedLoader && (software !== 'fabric' || verified?.data?.verifiedInstaller === selectedInstaller)))
    && (!needsLoader || loaderValid) && (software !== 'fabric' || installerValid) && (software !== 'paper' || buildValid)
    && !javaUnknown && (!experimental || selection.acknowledged))

  return {
    catalog, versionCatalog, version, loader: selection.loader, installer: selection.installer, build: selection.build,
    acknowledged: selection.acknowledged, experimental, needsLoader, loading, error, ready, requiredJavaMajor, javaUnknown,
    setVersion: (next: string) => update({ version: next, loader: '', installer: '', build: null, acknowledged: false }),
    setLoader: (loader: string) => update({ loader, acknowledged: false }),
    setInstaller: (installer: string) => update({ installer, acknowledged: false }),
    setBuild: (build: number | null) => update({ build }),
    setAcknowledged: (acknowledged: boolean) => update({ acknowledged }),
    retry: () => setAttempt((value) => value + 1),
  }
}

export type VersionCatalogState = ReturnType<typeof useVersionCatalog>
