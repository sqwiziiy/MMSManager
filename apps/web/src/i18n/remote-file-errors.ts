const errors: Record<string, readonly [string, string]> = {
  REMOTE_FILES_OFFLINE: ['The node file channel is offline.', 'Файловый канал узла не в сети.'],
  FILE_SESSION_EXPIRED: ['The connection changed. Reopen or retry the transfer.', 'Соединение изменилось. Откройте файл заново или повторите передачу.'],
  FILE_OPERATION_UNCONFIRMED: ['The node did not confirm the operation. Refresh before retrying.', 'Узел не подтвердил операцию. Обновите список перед повтором.'],
  REMOTE_SERVER_NOT_FOUND: ['This managed server is not available on the selected node.', 'Этот управляемый сервер недоступен на выбранном узле.'],
  MANAGED_SERVER_REQUIRED: ['The file manager is available only for managed servers.', 'Файловый менеджер доступен только для управляемых серверов.'],
  REMOTE_WORLD_PROTECTED: ['This world or world setting cannot be changed through remote files.', 'Этот мир или его настройки нельзя изменить через удалённые файлы.'],
  TRANSFER_NO_SPACE: ['The node does not have enough free disk space. The transfer was stopped.', 'На узле недостаточно свободного места. Передача остановлена.'],
  ENOSPC: ['The node ran out of disk space. Refresh before retrying.', 'На узле закончилось место. Обновите список перед повтором.'],
  POLL_RATE_LIMITED: ['Monitoring is temporarily rate-limited. Wait before refreshing.', 'Частота опроса временно ограничена. Подождите перед обновлением.'],
  DOWNLOAD_RATE_LIMITED: ['Your download limit was reached. Wait before retrying.', 'Достигнут лимит скачиваний вашей учётной записи. Подождите перед повтором.'],
  TRANSFER_QUOTA: ['The node reached its transfer quota. Cancel an unused transfer or retry later.', 'На узле исчерпан лимит передач. Отмените ненужную передачу или повторите позже.'],
  SERVER_FILE_BUSY: ['Another operation holds the server file lock. Retry after it completes.', 'Другая операция заняла файловую блокировку сервера. Повторите после её завершения.'],
  TRANSFER_BUSY: ['The node is busy with other transfers. Try again shortly.', 'Узел занят другими передачами. Попробуйте чуть позже.'],
  TRANSFER_NOT_FOUND: ['The transfer expired or could not be resumed. Start it again.', 'Срок передачи истёк или её нельзя возобновить. Начните заново.'],
  TRANSFER_SOURCE_CHANGED: ['The file changed on the node. Start a new download.', 'Файл на узле изменился. Начните новое скачивание.'],
  TRANSFER_OFFSET: ['The transfer position does not match the confirmed bytes.', 'Позиция передачи не совпадает с подтверждёнными байтами.'],
  TRANSFER_INTEGRITY: ['The transfer failed integrity verification.', 'Переданные данные не прошли проверку целостности.'],
  TRANSFER_INCOMPLETE: ['The file was not published because the transfer is incomplete.', 'Файл не сохранён, поскольку передача не завершена.'],
  FILE_UNSAFE: ['The path changed or is not safe for remote access.', 'Путь изменился или небезопасен для удалённого доступа.'],
  FILE_PROTECTED: ['The path is protected. No operation was performed.', 'Путь защищён. Операция не выполнена.'],
  FILE_CONFLICT: ['The file changed after it was opened. Your edits have not been saved.', 'Файл изменился после открытия. Ваши правки не сохранены.'],
  JAR_NOT_TRUSTED_ON_NODE: ['Approve this SHA-256 on the node before installing. Then retry installation.', 'Одобрите этот SHA-256 на узле, затем повторите установку.'],
  FILE_TOO_LARGE: ['The file exceeds the transfer size limit.', 'Размер файла превышает лимит передачи.'],
}
export function remoteFileErrorText(code: string | null, language: 'ru' | 'en'): string | undefined {
  return code ? errors[code]?.[language === 'ru' ? 1 : 0] : undefined
}
