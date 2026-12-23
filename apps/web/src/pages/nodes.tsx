import { TourInvitation } from '../onboarding/invitation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { HardDrive, KeyRound, Network, Plus, RefreshCw, Terminal } from 'lucide-react'
import { agentReleaseStatusSchema, agentTicketSchema, nodeListSchema, type AgentNode, type AgentReleaseStatus, type AgentTicket } from '@mmsmanager/shared/agent'
import { ApiRequestError, apiRequest } from '../api/client'
import { Badge, Button, Card, EmptyNote, PageHeading, SectionHeading } from '../components/ui'
import { useUiPreferences } from '../i18n/locale-context'
import { useRemoteTelemetry } from '../state/use-remote-telemetry'
import { RemoteHostReadings } from '../components/remote-telemetry'
import { NodeSetupGuide } from '../components/node-setup-guide'
import { compareAgentVersions, releaseArchitecture } from '../lib/agent-update'
import './nodes.css'

const endpoint = '/api/v1/admin/nodes'
type Action = 'rotate' | 'revoke' | 'remove'
const success = { parse: (v: unknown) => v }
export function NodesPage() {
  const { language } = useUiPreferences()
  const t = (en: string, ru: string) => (language === 'ru' ? ru : en)
  const [guide, setGuide] = useState(false)
  const [release, setRelease] = useState<AgentReleaseStatus | null>(null)
  const [releaseError, setReleaseError] = useState(false)
  const [releaseBusy, setReleaseBusy] = useState(false)
  const [releaseReload, setReleaseReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setReleaseBusy(true)
    void apiRequest(endpoint + '/agent-release', agentReleaseStatusSchema, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) { setRelease(result); setReleaseError(false) }
    }).catch(() => {
      if (!controller.signal.aborted) { setRelease(null); setReleaseError(true) }
    }).finally(() => { if (!controller.signal.aborted) setReleaseBusy(false) })
    return () => controller.abort()
  }, [releaseReload])
  const [nodes, setNodes] = useState<AgentNode[] | null>(null)
  const telemetry = useRemoteTelemetry(Boolean(nodes?.length))
  const readings = new Map(telemetry.nodes?.map((node) => [node.id, node]))
  const [name, setName] = useState(''),
    [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState(false),
    [error, setError] = useState<string | null>(null)
  const [ticket, setTicket] = useState<AgentTicket | null>(null)
  const [confirm, setConfirm] = useState<{ id: string; action: Action } | null>(null)
  const seq = useRef({ value: 0 })
  const refresh = useCallback(async () => {
    const n = ++seq.current.value
    try {
      const list = await apiRequest(endpoint, nodeListSchema)
      if (n === seq.current.value) {
        setNodes(list.nodes)
        setLoadError(false)
      }
    } catch {
      if (n === seq.current.value) setLoadError(true)
    }
  }, [])
  useEffect(() => {
    const tracker = seq.current
    void refresh()
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, 5000)
    return () => {
      ++tracker.value
      clearInterval(timer)
    }
  }, [refresh])
  useEffect(() => {
    if (!ticket) return
    const timer = setTimeout(() => setTicket(null), Math.max(0, Date.parse(ticket.expiresAt) - Date.now()))
    return () => clearTimeout(timer)
  }, [ticket])
  const action = async (target?: { id: string; action: Action }) => {
    if (busy) return
    setBusy(true)
    setError(null)
    setTicket(null)
    try {
      if (!target || target.action === 'rotate') {
        const path = target ? endpoint + '/' + target.id + '/rotate' : endpoint
        setTicket(
          await apiRequest(path, agentTicketSchema, {
            method: 'POST',
            body: JSON.stringify(target ? {} : { name: name.trim() }),
          }),
        )
        if (!target) setName('')
        setGuide(true)
      } else {
        const remove = target.action === 'remove'
        await apiRequest(
          endpoint + '/' + target.id + (remove ? '' : '/revoke'),
          success,
          remove ? { method: 'DELETE' } : { method: 'POST', body: '{}' },
        )
      }
      setConfirm(null)
      await refresh()
    } catch (e) {
      setError(e instanceof ApiRequestError ? (e.code ?? 'FAILED') : 'FAILED')
    } finally {
      setBusy(false)
    }
  }
  function download() {
    if (!ticket) return
    const u = URL.createObjectURL(new Blob([JSON.stringify(ticket) + '\n'], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = u
    a.download = 'mms-agent-' + ticket.nodeId + '.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(u), 1000)
  }
  const statuses = {
    online: t('Online', 'В сети'),
    offline: t('Offline', 'Не в сети'),
    connecting: t('Connecting', 'Подключается'),
    incompatible: t('Incompatible', 'Несовместим'),
  }
  return (
    <div className="nodes-page" data-no-translate>
      <TourInvitation id="nodes" />
      <PageHeading tourTarget="page-nodes"
        eyebrow={t('Infrastructure', 'Инфраструктура')}
        title={t('Nodes', 'Узлы')}
        description={t(
          'Monitor machines connected through MMSManager Agent.',
          'Следите за машинами, подключёнными через MMSManager Agent.',
        )}
      />
      <Card>
        <SectionHeading
          title={t('Register a node', 'Регистрация узла')}
          description={t(
            'Create a single-use ticket for a machine. Each agent connects out over HTTPS.',
            'Создайте одноразовый ключ для машины. Агент сам подключается к панели по HTTPS.',
          )}
        />
        <form
          data-guide-target="node-enroll" className="node-add"
          onSubmit={(e) => {
            e.preventDefault()
            void action()
          }}
        >
          <label>
            {t('Node name', 'Название узла')}
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={64}
              required
              placeholder={t('e.g. Survival host', 'Например, сервер выживания')}
            />
          </label>
          <Button type="submit" kind="primary" icon={Plus} disabled={busy || !name.trim()}>
            {t('Add node', 'Добавить узел')}
          </Button>
        </form>
        {error && (
          <p role="alert">
            {error === 'AGENT_HTTPS_REQUIRED'
              ? t(
                  'Configure an HTTPS panel origin before registering a node.',
                  'Перед регистрацией укажите HTTPS-адрес панели.',
                )
              : error === 'NODE_ARCHIVE_REFERENCE'
                ? t(
                    'Archived server history references this node. Revoke its credentials to disconnect it; keep the node record.',
                    'Архив истории серверов связан с этим узлом. Для отключения отзовите его ключи; запись об узле нужно сохранить.',
                  )
              : error === 'NODE_LIMIT_REACHED'
                ? t(
                    'Node limit reached. Remove an unused revoked node.',
                    'Достигнут лимит узлов. Удалите неиспользуемый отозванный узел.',
                  )
                : t(
                    'The change could not be completed. Refresh and retry.',
                    'Не удалось применить изменение. Обновите список и повторите попытку.',
                  )}
          </p>
        )}
        <div className="node-release-controls">
          <Button data-guide-target="node-setup" icon={Terminal} aria-expanded={guide} onClick={() => setGuide((value) => !value)}>
            {guide ? t('Hide installation guide', 'Скрыть инструкцию установки') : t('Open setup wizard', 'Открыть мастер подключения')}
          </Button>
        </div>
        {ticket && (
          <div className="node-ticket" role="status">
            <KeyRound size={20} />
            <div>
              <strong>{t('Enrollment ticket ready', 'Ключ регистрации готов')}</strong>
              <p>
                {t(
                  'Transfer privately to the agent owner (mode 0600). Valid until',
                  'Передайте файл владельцу агента защищённым способом (права 0600). Действует до',
                )}{' '}
                {new Date(ticket.expiresAt).toLocaleTimeString(language)}.
              </p>
              <Button onClick={download}>{t('Download ticket', 'Скачать ключ')}</Button>{' '}
              <Button kind="quiet" onClick={() => setTicket(null)}>
                {t('Dismiss', 'Скрыть')}
              </Button>
            </div>
          </div>
        )}
        {guide && <NodeSetupGuide panel={release?.panel ?? null} ticketReady={Boolean(ticket)} onDownload={download} />}
      </Card>
      <Card className="node-release-card">
        <SectionHeading title={t('Agent releases', 'Релизы агента')} description={t('Update checks only. An operator applies verified packages locally on the node.',
          'Здесь только проверка обновлений. Проверенные пакеты устанавливает оператор непосредственно на узле.')} />
        <div className="node-release-controls">
          <Button icon={RefreshCw} disabled={releaseBusy} onClick={() => setReleaseReload(n => n + 1)}>
            {t('Check releases', 'Проверить релизы')}
          </Button>
          <span role="status">{releaseBusy ? t('Checking…', 'Проверка…') : releaseError ? t('Release status unavailable.', 'Не удалось получить сведения о релизах.')
            : release?.state === 'invalid' ? t('The release manifest could not be verified.', 'Подпись или данные манифеста не прошли проверку.')
              : release?.release ? t('Verified release', 'Проверенный релиз') + ' ' + release.release.version + ' · #' + release.release.revision
                : t('No trusted release manifest configured.', 'Доверенный манифест релизов не настроен.')}</span>
        </div>
      </Card>
      <SectionHeading
        title={t('Registered nodes', 'Зарегистрированные узлы')}
        description={t(
          'Read-only host and server inventory. Offline nodes show their last observation.',
          'Сведения об узле и список серверов доступны только для чтения. Для отключённых узлов показаны последние полученные данные.',
        )}
      />
      {loadError && (
        <p role="alert">
          {t(
            'Cannot refresh node status. Displayed observations may be stale.',
            'Не удалось обновить статусы узлов. Показанные данные могли устареть.',
          )}{' '}
          <Button onClick={() => void refresh()}>{t('Retry', 'Повторить')}</Button>
        </p>
      )}
      {telemetry.failed && <p role="status">{t('Live readings could not be refreshed.', 'Не удалось обновить телеметрию.')}</p>}
      {nodes === null && !loadError && <p role="status">{t('Loading nodes…', 'Загрузка узлов…')}</p>}
      {nodes?.length === 0 && (
        <Card data-guide-target="node-empty">
          <EmptyNote
            icon={Network}
            title={t('No nodes registered', 'Узлов пока нет')}
            detail={t(
              'Register a game host to create or manage servers, including an agent on this machine.',
              'Зарегистрируйте игровой узел, чтобы создавать серверы и управлять ими. Агент может работать и на этой машине.',
            )}
          />
        </Card>
      )}
      <div className="node-grid">
        {nodes?.map((node) => (
          <Card key={node.id} className="node-card">
            <div data-guide-target="node-status" className="node-title">
              <span className="node-icon">
                <HardDrive size={19} />
              </span>
              <h3>{node.name}</h3>
              <Badge tone={node.status === 'online' ? 'good' : node.status === 'incompatible' ? 'warn' : 'neutral'}>
                {statuses[node.status]}
              </Badge>
            </div>
            {readings.has(node.id) && <RemoteHostReadings node={readings.get(node.id)!} detailed failed={telemetry.failed} />}
            <dl>
              {[
                [t('Node ID', 'ID узла'), node.id],
                [t('Hostname', 'Имя машины'), node.host?.hostname],
                [t('Operating system', 'Операционная система'), node.host?.os],
                [t('Architecture', 'Архитектура'), node.host?.arch],
                [t('Agent version', 'Версия агента'), node.host?.agentVersion],
                [t('Release revision', 'Номер сборки'), node.host?.agentReleaseRevision?.toString()],
                [t('Panel protocol', 'Протокол панели'), node.status === 'online' ? t('Compatible with panel', 'Совместим с панелью')
                  : node.status === 'incompatible' ? t('Protocol mismatch', 'Версии протокола не совпадают') : t('Not verified for current connection', 'Не подтверждён для текущего подключения')],
                [
                  t('Last contact', 'Последняя связь'),
                  node.lastSeenAt ? new Date(node.lastSeenAt).toLocaleString(language) : null,
                ],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v ?? '—'}</dd>
                </div>
              ))}
            </dl>
            {node.host && <p className="node-update-note">{nodeUpdateLabel(node, releaseBusy ? null : release, t)}</p>}
            <strong>{t('Registered servers', 'Зарегистрированные серверы')}</strong>
            {node.inventoryState !== 'ready' && (
              <p>
                {node.inventoryState === 'unavailable'
                  ? t(
                      'Registry unavailable. Last known entries are shown.',
                      'Реестр недоступен. Показаны последние известные записи.',
                    )
                  : node.servers.length
                    ? t(
                        'No registry configured. Last known entries are shown.',
                        'Реестр не настроен. Показаны последние известные записи.',
                      )
                    : t('No registry configured.', 'Реестр не настроен.')}
              </p>
            )}
            {node.inventoryState === 'ready' && !node.servers.length && (
              <p>{t('No registered servers', 'Нет зарегистрированных серверов')}</p>
            )}
            {!!node.servers.length && (
              <ul>
                {node.servers.map((s) => (
                  <li key={s.id}>
                    <span>{s.name}</span>
                    <small>{[s.software, s.version].filter(Boolean).join(' · ')}</small>
                  </li>
                ))}
              </ul>
            )}
            {node.revoked && <p>{t('Credentials revoked', 'Учётные данные отозваны')}</p>}
            {confirm?.id === node.id ? (
              <div className="node-confirm">
                <p>
                  {confirm.action === 'rotate'
                    ? t(
                        'Invalidate the current key and issue a new ticket?',
                        'Аннулировать текущий ключ и выдать новый?',
                      )
                    : confirm.action === 'remove'
                      ? t(
                          'Remove this revoked node and its cached inventory?',
                          'Удалить отозванный узел и его сохранённый список серверов?',
                        )
                      : t(
                          'Disconnect this node and revoke its credentials?',
                          'Отключить узел и отозвать его учётные данные?',
                        )}
                </p>
                <Button disabled={busy} kind="danger" onClick={() => void action(confirm)}>
                  {t('Confirm', 'Подтвердить')}
                </Button>{' '}
                <Button disabled={busy} onClick={() => setConfirm(null)}>
                  {t('Cancel', 'Отмена')}
                </Button>
              </div>
            ) : (
              <div className="node-actions">
                <Button disabled={busy} onClick={() => setConfirm({ id: node.id, action: 'rotate' })}>
                  {t('Rotate key', 'Сменить ключ')}
                </Button>
                <Button
                  disabled={busy}
                  kind="quiet"
                  onClick={() => setConfirm({ id: node.id, action: node.revoked ? 'remove' : 'revoke' })}
                >
                  {node.revoked ? t('Remove node', 'Удалить узел') : t('Revoke credentials', 'Отозвать доступ')}
                </Button>
              </div>
            )}
          </Card>
        ))}
      </div>
    </div>
  )
}

function nodeUpdateLabel(node: AgentNode, info: AgentReleaseStatus | null, t: (en: string, ru: string) => string) {
  const host = node.host, release = info?.release
  if (!host || !release) return t('No verified update information.', 'Нет проверенных сведений об обновлении.')
  const arch = releaseArchitecture(host.arch)
  if (!arch || !/^Linux(?:\s|$)/.test(host.os) || !release.targets.includes(arch))
    return t('No verified package for this platform.', 'Нет проверенного пакета для этой платформы.')
  if (!release.compatible) return t('This release is incompatible with the panel.', 'Этот релиз несовместим с панелью.')
  const comparison = compareAgentVersions(host.agentVersion, release.version)
  if (node.status !== 'online' || node.revoked)
    return t('Reconnect to confirm the installed release.', 'Подключите узел, чтобы подтвердить установленный релиз.')
  if (host.agentReleaseRevision !== undefined) {
    return host.agentReleaseRevision < release.revision
      ? t('Verified update available. Confirm it on the node.', 'Доступно проверенное обновление. Подтвердите его на узле.')
      : t('No newer verified release for this node.', 'Нет более нового проверенного релиза для узла.')
  }
  if (comparison === -1) return t('Verified update available. Confirm it on the node.', 'Доступно проверенное обновление. Подтвердите его на узле.')
  if (comparison === 1) return t('No newer verified release for this node.', 'Нет более нового проверенного релиза для узла.')
  return t('Check the installed revision locally with mms-agentctl check.', 'Проверьте установленную сборку на узле командой mms-agentctl check.')
}
