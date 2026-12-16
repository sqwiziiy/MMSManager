import { useEffect, useId, useState } from 'react'
import { AlertTriangle, Cpu, LoaderCircle, RefreshCw, Search } from 'lucide-react'
import type { InstallCatalog, InstallSoftware } from '@mmsmanager/shared'
import type { VersionCatalogState } from '../lib/use-version-catalog'
import { currentLocale, translateText } from '../i18n/catalog'
import { Button, Field } from './ui'

const tr = (value: string) => translateText(value, currentLocale())
const installers = (catalog: InstallCatalog | null) => catalog?.installerVersions ?? (catalog?.installerVersion ? [catalog.installerVersion] : [])

function SearchableChoice({ label, searchLabel, value, options, onChange, disabled, groups, labels }: {
  label: string; searchLabel: string; value: string; options: string[]; onChange: (value: string) => void; disabled: boolean
  groups?: { label: string; values: string[] }[]; labels?: (id: string) => string
}) {
  const [search, setSearch] = useState('')
  const id = useId()
  const matching = options.filter((option) => option.toLowerCase().includes(search.trim().toLowerCase()))
  const visible = new Set(matching.slice(0, 100))
  if (value) visible.add(value)
  const renderOption = (option: string) => <option key={option} value={option}>{labels?.(option) ?? option}</option>
  if (options.length === 1 && value === options[0] && !disabled) return <Field label={label}><input aria-label={label} value={labels?.(value) ?? value} readOnly data-no-translate /></Field>
  return <div className="field catalog-choice">
    <label className="field-label" htmlFor={id}>{label}</label>
    {options.length > 8 && <div className="catalog-search"><Search size={14} /><input type="search" aria-label={searchLabel} placeholder={searchLabel} value={search} disabled={disabled} onChange={(event) => setSearch(event.target.value)} /></div>}
    <select id={id} aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled || !options.length}>
      <option value="">{tr('Choose a version')}</option>
      {groups ? groups.map((group) => {
        const members = group.values.filter((option) => visible.has(option))
        return members.length ? <optgroup key={group.label} label={group.label}>{members.map(renderOption)}</optgroup> : null
      }) : [...visible].map(renderOption)}
    </select>
    {matching.length > 100 && <small className="field-hint">{tr('Showing the first 100 matches. Search to find older versions.')}</small>}
  </div>
}

export function VersionCatalogPicker({ software, state, gameLabel = 'Minecraft version', loaderLabel }: {
  software: InstallSoftware; state: VersionCatalogState; gameLabel?: string; loaderLabel: string
}) {
  const [channel, setChannel] = useState<'all' | 'release' | 'snapshot'>('all')
  useEffect(() => { setChannel('all') }, [software])
  const base = state.catalog
  const detail = state.versionCatalog
  const versions = base?.versions ?? []
  const hasChannels = Boolean(base?.versionChannels && Object.values(base.versionChannels).some((item) => item !== 'release'))
  const filtered = versions.filter((id) => channel === 'all' || (channel === 'release' ? base?.versionChannels?.[id] === 'release' : base?.versionChannels?.[id] !== 'release'))
  const gameOptions = filtered
  const loaderOptions = [...(detail?.loaders ?? []), ...(detail?.experimentalLoaders ?? [])]
  const stableInstallers = installers(detail)
  const experimentalInstallers = detail?.experimentalInstallers ?? []
  const reason = detail?.unavailableReason
  const reasons = {
    'version-unavailable': 'This version has no supported official server artifact.',
    'java-unknown': 'The official metadata does not declare a Java requirement.',
    'no-stable-build': 'No stable Paper build with a verified checksum is available.',
    'no-loader': 'No stable loader is available. Review experimental choices if listed.',
    'no-installer': 'No stable installer is available. Review experimental choices if listed.',
  }
  const loaderLabelText = (id: string) => {
    const flags = detail?.loaderLabels?.[id]
    return [id, flags?.recommended ? tr('Recommended') : '', flags?.latest ? tr('Latest') : ''].filter(Boolean).join(' · ')
  }
  return <div className="version-catalog">
    {hasChannels && <div className="catalog-channels" role="group" aria-label={tr('Version channel')}>
      {(['all', 'release', 'snapshot'] as const).map((item) => <button key={item} type="button" className={channel === item ? 'active' : ''} aria-pressed={channel === item} onClick={() => {
        setChannel(item)
        if (item !== 'all') {
          const matching = versions.filter((id) => item === 'release' ? base?.versionChannels?.[id] === 'release' : base?.versionChannels?.[id] !== 'release')
          if (!matching.includes(state.version) && matching[0]) state.setVersion(matching[0])
        }
      }}>
        {tr(item === 'all' ? 'All versions' : item === 'release' ? 'Releases' : 'Snapshots and previews')}
      </button>)}
    </div>}
    <div className="install-select-grid">
      <SearchableChoice key={software + channel} label={tr(gameLabel)} searchLabel={tr('Search Minecraft versions')} value={state.version} options={gameOptions}
        onChange={state.setVersion} disabled={!base} labels={(id) => {
          const type = base?.versionChannels?.[id]
          return type && type !== 'release' ? `${id} · ${tr(type === 'rc' ? 'Release candidate' : type === 'prerelease' ? 'Pre-release' : 'Snapshot')}` : id
        }} />
      {state.needsLoader && <SearchableChoice key={software + ':loader'} label={tr(loaderLabel)} searchLabel={tr('Search loader versions')} value={state.loader}
        options={loaderOptions} onChange={state.setLoader} disabled={!detail} labels={loaderLabelText}
        groups={[{ label: tr(software === 'forge' ? 'Published builds' : 'Stable'), values: detail?.loaders ?? [] }, { label: tr('Experimental'), values: detail?.experimentalLoaders ?? [] }]} />}
      {software === 'fabric' && <SearchableChoice label={tr('Fabric installer version')} searchLabel={tr('Search installer versions')} value={state.installer}
        options={[...stableInstallers, ...experimentalInstallers]} onChange={state.setInstaller} disabled={!detail}
        groups={[{ label: tr('Stable'), values: stableInstallers }, { label: tr('Experimental'), values: experimentalInstallers }]} />}
      {software === 'paper' && <SearchableChoice label={tr('Paper stable build')} searchLabel={tr('Search Paper builds')} value={state.build?.toString() ?? ''}
        options={(detail?.builds ?? []).map(String)} onChange={(value) => state.setBuild(Number(value) || null)} disabled={!detail} />}
    </div>
    {state.loading && <div className="install-inline-status" role="status"><LoaderCircle className="spin" size={14} />{tr('Contacting official version metadata…')}</div>}
    {state.error && <div className="install-error-inline" role="alert"><AlertTriangle size={15} /><span>{tr(state.error)}</span><Button kind="secondary" icon={RefreshCw} onClick={state.retry}>{tr('Retry')}</Button></div>}
    {!state.loading && !state.error && base && !versions.length && <div className="install-info-row">{tr('No official versions are available.')}</div>}
    {reason && <div className="install-error-inline" role="status"><AlertTriangle size={15} /><span>{tr(reasons[reason])}{reason === 'no-stable-build' && detail?.paperChannels?.length ? ` (${detail.paperChannels.join(', ')})` : ''}</span></div>}
    {state.javaUnknown && <div className="install-error-inline" role="status"><AlertTriangle size={15} /><span>{tr('The official metadata does not declare a Java requirement.')}</span></div>}
    {state.requiredJavaMajor && !reason && !state.javaUnknown && <div className="install-info-row"><Cpu size={15} /><span>{tr('Required Java version')} {state.requiredJavaMajor}+</span></div>}
    {state.experimental && <div className="catalog-experimental">
      <div className="server-software-warning"><AlertTriangle size={16} /><span>{tr('Experimental versions may be unstable and can change without notice.')}</span></div>
      <label className="install-eula-check"><input type="checkbox" checked={state.acknowledged} onChange={(event) => state.setAcknowledged(event.target.checked)} /><span>{tr('I understand and accept the experimental version risk.')}</span></label>
    </div>}
  </div>
}
