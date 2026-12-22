import { useState } from 'react'
import { Clipboard, Terminal } from 'lucide-react'
import { useUiPreferences } from '../i18n/locale-context'
import { Button } from './ui'

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

export function NodeSetupGuide({ panel, ticketReady, onDownload }: {
  panel: string | null; ticketReady: boolean; onDownload: () => void
}) {
  const { language } = useUiPreferences()
  const t = (en: string, ru: string) => language === 'ru' ? ru : en
  const [privateCA, setPrivateCA] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')
  const enrollment = 'sudo mms-agentctl enroll --panel ' + shellQuote(panel ?? 'https://panel.example.org') +
    " --ticket-file './enrollment.json'" + (privateCA ? " --ca-file './panel-ca.pem'" : '')
  async function copy() {
    try { await navigator.clipboard.writeText(enrollment); setCopyState('done') }
    catch { setCopyState('failed') }
  }
  return <section className="node-setup-guide" aria-label={t('Agent setup wizard', 'Мастер подключения агента')}>
    <ol className="node-setup-steps">
      <li><strong>{t('Install the verified Linux package', 'Установите проверенный пакет для Linux')}</strong>
        <p>{t('On the node, use the signed Linux x86_64 or ARM64 artifact and a release public key obtained separately from a trusted source. Follow the installer guide before running anything as root.',
          'На узле используйте подписанный пакет Linux x86_64 или ARM64 и отдельно полученный доверенный открытый ключ релиза. Перед запуском от root проверьте пакет по инструкции.')}</p>
        <p>{t('Verify the installer script separately. Keep the two package archives beside the signed manifest and replace the example fingerprint with the trusted SHA-256 of the public key.',
          'Проверьте сам скрипт установщика отдельно. Положите два архива рядом с подписанным манифестом и замените пример отпечатком SHA-256 доверенного открытого ключа.')}</p>
        <pre className="node-install-command"><code>{"sudo /usr/bin/python3 -I ./mms-agentctl.py install --manifest ./manifest.json --signature ./manifest.sig --public-key ./release.pub --fingerprint 'TRUSTED_KEY_SHA256' --confirm"}</code></pre>
      </li>
      <li><strong>{t('Transfer the single-use ticket', 'Передайте одноразовый ключ')}</strong>
        <p>{t('Save the downloaded file privately as enrollment.json on that node and restrict it to mode 0600. Never paste the ticket contents in a command, URL, or chat.',
          'Передайте скачанный файл на узел защищённым способом, сохраните его как enrollment.json с правами 0600. Не вставляйте содержимое в команду, URL или чат.')}</p>
        {ticketReady && <Button onClick={onDownload}>{t('Download enrollment file', 'Скачать файл регистрации')}</Button>}
      </li>
      <li><strong>{t('Connect and check the node', 'Подключите и проверьте узел')}</strong>
        {!panel && <p role="status">{t('Replace the example with the panel’s configured HTTPS origin. HTTP and skipping certificate checks are not supported.',
          'Замените пример настроенным HTTPS-адресом панели. HTTP и отключение проверки сертификатов не поддерживаются.')}</p>}
        <label className="node-ca-choice"><input type="checkbox" checked={privateCA} onChange={(event) => {
          setPrivateCA(event.target.checked); setCopyState('idle')
        }} /> {t('Use a private trusted CA', 'Использовать свой доверенный CA')}</label>
        <div className="node-command"><Terminal size={16} aria-hidden="true" /><code>{enrollment}</code>
          <Button icon={Clipboard} onClick={() => void copy()}>{t('Copy enrollment command', 'Копировать команду подключения')}</Button>
        </div>
        {copyState !== 'idle' && <p role="status">{copyState === 'done' ? t('Command copied. It contains no ticket secret.', 'Команда скопирована без секрета регистрации.')
          : t('Clipboard unavailable. Select and copy the command above.', 'Буфер обмена недоступен. Выделите и скопируйте команду выше.')}</p>}
        <p>{t('Run mms-agentctl doctor and mms-agentctl status on the node for TLS, connectivity and service diagnostics. Only the local operator can install or update services.',
          'На узле запустите mms-agentctl doctor и mms-agentctl status, чтобы проверить TLS, связь и службы. Устанавливать и обновлять службы может только оператор узла.')}</p>
        <pre className="node-install-command"><code>sudo mms-agentctl check --manifest ./manifest.json --signature ./manifest.sig</code></pre>
      </li>
    </ol>
  </section>
}
