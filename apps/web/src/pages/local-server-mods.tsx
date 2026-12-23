import { currentLocale } from '../i18n/catalog'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Ban, Check, Folder, Package, RefreshCw, RotateCcw, Search, Shield, Trash2 } from 'lucide-react'
import type { ServerModEntry, ServerModsInventory } from '@mmsmanager/shared'
import { getServerMods, setServerModEnabled, quarantineServerMod, restoreQuarantinedMod } from '../api/servers'
import { translateText } from '../i18n/catalog'
import { JarBatchUpload } from '../components/jar-batch-upload'
import { Badge, Button, Card } from '../components/ui'

export function LocalMods({ serverId, remoteNodeId, available = true, software, managed, canManage, runtimeStatus, delegated }: { serverId: string; remoteNodeId?: string; available?: boolean; software: string; managed: boolean; canManage: boolean; runtimeStatus: string; delegated?: { upload: boolean; replace: boolean; enable: boolean; disable: boolean; remove: boolean } }) {
  const target = useMemo(() => remoteNodeId ? { nodeId: remoteNodeId, serverId } : serverId, [remoteNodeId, serverId])
  const tr = (value: string) => translateText(value, currentLocale())
  const [inventory, setInventory] = useState<ServerModsInventory | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'enabled' | 'disabled' | 'quarantined'>('all')

  const reload = useCallback(async (signal?: AbortSignal) => {
    if (!available) { setLoading(false); return }
    setLoading(true)
    try {
      const result = await getServerMods(target, signal)
      if (!signal?.aborted) { setInventory(result); setError(null) }
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) setError(issue instanceof Error ? issue.message : 'The mod inventory is unavailable.')
    } finally { if (!signal?.aborted) setLoading(false) }
  }, [available, target])

  useEffect(() => {
    const controller = new AbortController()
    void reload(controller.signal)
    return () => controller.abort()
  }, [reload])

  const canMutate = Boolean(available && managed && inventory?.supported && ['stopped', 'running', 'crashed', 'error'].includes(runtimeStatus))
  const allow = (key: 'upload'|'replace'|'enable'|'disable'|'remove') => canMutate && (canManage || delegated?.[key] === true)
  const visibleItems = (inventory?.items ?? []).filter((item) => (filter === 'all' || item.state === filter)
    && `${item.fileName} ${item.modId ?? ''} ${item.name ?? ''} ${item.artifactVersion ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))
  const mutate = async (work: () => Promise<ServerModsInventory>, success: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await work()
      setInventory(updated)
      setNotice(updated.restartRequired ? `${success} Restart required before the change takes effect.` : `${success} The file will be used the next time this server starts.`)
    } catch (issue) { setError(issue instanceof Error ? issue.message : 'The file operation could not be completed.') }
    finally { setBusy(false) }
  }
  const loaderLabel = software === 'fabric' ? 'Fabric mods' : software === 'paper' ? 'Paper plugins' : 'Mod and plugin files'
  return <div className="local-mods-layout">
    <Card className="local-mods-card">
      <div className="local-mods-header"><div><div className="card-kicker"><Package size={15} /> File-backed inventory</div><h3>{tr(loaderLabel)}</h3><p>Reads JAR metadata from the registered server directory. Archives are never extracted.</p></div><div className="local-mods-header-actions"><Badge tone={inventory?.supported ? 'good' : 'warn'}>{inventory?.supported ? <span data-no-translate>{inventory.loader}</span> : software === 'vanilla' ? tr('Not supported') : tr('Unknown loader')}</Badge><Button icon={RefreshCw} disabled={!available || loading || busy || batchBusy} onClick={() => void reload()}>Reload</Button></div></div>
      {!managed && <div className="local-inline-note"><Shield size={15} /> Imported server folders are read only.</div>}
      {inventory?.restartRequired && <div className="local-restart-banner"><RefreshCw size={16} /><span><strong>Restart required</strong><small>File changes are saved, but a running server does not hot-load or unload mods.</small></span></div>}
      {error && <div className="local-inline-error" role="alert">{error}</div>}
      {notice && <div className="local-saved-note" role="status"><Check size={15} />{notice}</div>}
      {inventory?.supported && managed && (canManage || delegated?.upload || delegated?.replace || remoteNodeId) && <JarBatchUpload key={serverId} target={target}
        inventory={inventory.items} disabled={!available || busy || (!allow('upload') && !allow('replace'))} allowReplace={allow('replace')} onBusyChange={setBatchBusy} onComplete={() => void reload()} />}
      {loading && !inventory ? <div className="local-mods-state"><span className="loading-pulse" /> {remoteNodeId ? tr('Reading the remote mod directory…') : tr('Reading the local mod directory…')}</div>
        : error && !inventory ? <div className="local-mods-state"><AlertTriangle size={20} /><strong>Inventory unavailable</strong><Button icon={RefreshCw} onClick={() => void reload()}>Retry</Button></div>
          : !inventory?.supported ? <div className="local-mods-state"><Package size={20} /><strong>This server type is not supported</strong><span>Fabric, Forge and NeoForge use mods; Paper uses plugins. Vanilla does not have a managed extension folder.</span></div>
            : <>
              <div className="local-mods-toolbar"><label className="local-mod-search"><Search size={15} /><input aria-label={tr('Search mods and plugins')} placeholder={tr('Search files and metadata')} value={query} onChange={(event) => setQuery(event.target.value)} /></label><div className="local-mod-filters" aria-label={tr('Filter mod files')}>{(['all', 'enabled', 'disabled', 'quarantined'] as const).map((value) => <button type="button" key={value} className={filter === value ? 'active' : ''} onClick={() => setFilter(value)}>{tr(value === 'all' ? 'All' : value[0]!.toUpperCase() + value.slice(1))}</button>)}</div></div>
              <div className="local-mod-counts"><span><strong>{inventory.items.filter((item) => item.state === 'enabled').length}</strong> {tr('enabled')}</span><span><strong>{inventory.items.filter((item) => item.state === 'disabled').length}</strong> {tr('disabled')}</span><span><strong>{inventory.items.filter((item) => item.state === 'quarantined').length}</strong> {tr('in quarantine')}</span><span className="local-mod-directory"><Folder size={13} /> <span data-no-translate>{inventory.loadDirectory}/</span></span></div>
              {inventory.truncated && <div className="local-inline-note">The inventory reached its safe scan limit. Some files may not be shown.</div>}
              {visibleItems.length ? <div className="local-mod-list">{visibleItems.map((item) => <LocalModRow key={`${item.state}:${item.id}`} item={item} canEnable={allow('enable')} canDisable={allow('disable')} canRemove={allow('remove')} busy={busy || batchBusy} onEnable={() => void mutate(() => setServerModEnabled(target, item.fileName, true), 'Mod enabled.')} onDisable={() => void mutate(() => setServerModEnabled(target, item.fileName, false), 'Mod disabled.')} onQuarantine={() => { if (window.confirm(`Move ${item.fileName} to recoverable quarantine? The file will be preserved outside the loader directory.`)) void mutate(() => quarantineServerMod(target, item.fileName), 'File moved to quarantine.') }} onRestore={() => void mutate(() => restoreQuarantinedMod(target, item.id), 'File restored to the loader directory.')} />)}</div>
                : <div className="local-mods-state"><Package size={20} /><strong>{query ? 'No matching files' : filter === 'all' ? 'No mod or plugin JARs found' : `No ${filter} files`}</strong><span>{query ? 'Try a different search.' : `The ${inventory.loadDirectory}/ directory contains no recognized JAR files.`}</span></div>}
            </>}
      <div className="local-detail-callout"><Shield size={15} /><span>{translateText('Disabled JARs and quarantined files are stored under this managed server\'s private .mmsmanager directory.', currentLocale())}</span></div>
    </Card>
  </div>
}

function LocalModRow({ item, canEnable, canDisable, canRemove, busy, onEnable, onDisable, onQuarantine, onRestore }: { item: ServerModEntry; canEnable: boolean; canDisable: boolean; canRemove: boolean; busy: boolean; onEnable: () => void; onDisable: () => void; onQuarantine: () => void; onRestore: () => void }) {
  const tr = (value: string) => translateText(value, currentLocale())
  const stateTone = item.state === 'enabled' ? 'good' : item.state === 'quarantined' ? 'warn' : 'neutral'
  const label = (verb: string) => `${translateText(verb, currentLocale())} ${item.fileName}`
  return <article className="local-mod-row"><span className={`local-mod-file-icon state-${item.state}`}><Package size={17} /></span><div className="local-mod-info"><div className="local-mod-title"><strong data-no-translate>{item.name ?? item.fileName}</strong><Badge tone={stateTone}>{tr(item.state === 'quarantined' ? 'Quarantined' : item.state)}</Badge>{item.metadataState === 'unknown' && <Badge>{tr('Metadata unknown')}</Badge>}</div><p><span data-no-translate>{item.fileName}</span>{item.modId && <span> · ID <span data-no-translate>{item.modId}</span></span>}{item.artifactVersion && <span> · {tr('Version')} <span data-no-translate>{item.artifactVersion}</span></span>}</p><small>{tr(item.metadataKind === 'fabric' ? 'Fabric metadata' : item.metadataKind === 'paper' ? 'Paper plugin metadata' : 'No recognized metadata')}{item.minecraftConstraint ? <> · <span data-no-translate>Minecraft</span> <span data-no-translate>{item.minecraftConstraint}</span></> : ''}{item.loaderConstraint ? <> · Loader <span data-no-translate>{item.loaderConstraint}</span></> : ''}{item.dependencies === null ? <> · {tr('Dependencies unknown')}</> : item.dependencies.length ? <> · {translateText('Dependencies', currentLocale())} <span data-no-translate>{item.dependencies.join(', ')}</span></> : ''} · <span data-no-translate>{formatBytes(item.sizeBytes)}</span></small></div><div className="local-mod-actions">
    {item.state === 'enabled' && <Button className="local-row-icon-action" disabled={!canDisable || busy} icon={Ban} title={label('Disable')} aria-label={label('Disable')} onClick={onDisable} />}
    {item.state === 'disabled' && <Button className="local-row-icon-action" disabled={!canEnable || busy} icon={Check} title={label('Enable')} aria-label={label('Enable')} onClick={onEnable} />}
    {item.state === 'quarantined' ? <Button className="local-row-icon-action" disabled={!canEnable || busy} icon={RotateCcw} title={label('Restore')} aria-label={label('Restore')} onClick={onRestore} /> : <Button className="local-row-icon-action" kind="quiet" disabled={!canRemove || busy} icon={Trash2} title={label('Quarantine')} aria-label={label('Quarantine')} onClick={onQuarantine} />}
  </div></article>
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1_048_576) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / 1_048_576).toFixed(1)} MiB`
}
