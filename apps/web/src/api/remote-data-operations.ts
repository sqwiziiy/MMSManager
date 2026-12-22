import { apiInvalidResponseError, apiRequest, ApiRequestError } from './client'
import { currentLocale, translateApiError, translateText } from '../i18n/catalog'

export type DataOperation = {
  id: string
  kind: string
  state: 'running' | 'succeeded' | 'failed' | 'uncertain'
  processedBytes: number
  updatedAt: string
  error: string | null
  result: unknown
}

const operationErrors: Record<string, string> = {
  DATA_JOURNAL_RECOVERY_REQUIRED: 'The node journal is full of unresolved operations. Resolve existing operations before starting new ones.',
  DATA_TICKET_REQUIRED: 'A new operation ticket is required. Check panel and agent versions.',
  DATA_TICKET_STALE: 'The operation ticket is stale or already used. Check the node journal before retrying.',
  DATA_RECOVERY_REQUIRED: 'Check the recovery journal on the node before starting the server or repeating the operation.',
  DATA_OPERATION_BUSY_OR_UNCERTAIN: 'Another operation is running or still needs recovery.',
  INTERRUPTED_ROLLED_BACK: 'The operation was interrupted and rolled back. It was not replayed.',
  INTERRUPTED_BEFORE_PUBLICATION: 'The operation was interrupted before any result was published.',
  RESTORE_ROLLBACK_FAILED: 'Restore could not roll back safely. Server start is blocked until an operator checks the original and recovery folders.',
  RESTORE_SAFETY_INCOMPLETE: 'The archive or current server has excluded or unsafe entries. Restore was refused.',
  RESTORE_EXCLUSIONS_CONFLICT: 'This archive has user exclusions and cannot be used for a full restore.',
  SERVER_WORLD_TRASH_NOT_EMPTY: 'Restore or remove the entries in world trash before restoring the whole server.',
  WORLD_CONFLICT: 'The destination already exists. Nothing was overwritten.',
  WORLD_NOT_STOPPED: 'Stop the managed server before changing worlds.',
  WORLD_GROUP_UNSAFE: 'The world cannot be safely separated from its linked dimensions.',
  WORLD_PATH_UNSAFE: 'The world path is unsafe or changed during the operation.',
  WORLD_SAFETY_INCOMPLETE: 'Could not verify a complete safety backup. World data was not discarded.',
  WORLD_RECOVERY_REQUIRED: 'World recovery is pending. Server start is blocked.',
  WORLD_NO_SPACE: 'Not enough free space for a verified copy. Unverified data was not discarded.',
  BACKUP_DISK_SPACE: 'Not enough free disk space for the backup.',
  BACKUP_QUOTA_EXCEEDED: 'The backup storage quota was reached.',
  BACKUP_CHECKSUM_FAILED: 'The archive failed integrity verification.',
  BACKUP_DELETE_CONFLICT: 'This backup is retained by a recovery record and cannot be removed.',
  PROPERTY_SAVE_CONFLICT: 'Server properties changed. Reopen this action to read the current revision.',
}

export function dataOperationErrorText(code: string | null) {
  return translateApiError((code && operationErrors[code]) || 'Node operation failed. Check the recovery receipt for details.', code, currentLocale())
}

export class DataOperationRecovered extends Error {
  constructor() {
    super(translateText('The node recovered this operation. The inventory shows the current result.', currentLocale()))
    this.name = 'DataOperationRecovered'
  }
}

function operation(value: unknown): DataOperation {
  if (!value || typeof value !== 'object') throw new TypeError('Invalid data operation')
  const item = value as Partial<DataOperation>
  if (typeof item.id !== 'string' || typeof item.kind !== 'string' || !item.state ||
    !['running', 'succeeded', 'failed', 'uncertain'].includes(item.state) ||
    !Number.isSafeInteger(item.processedBytes) || item.processedBytes! < 0 ||
    typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt)) ||
    (item.error !== null && typeof item.error !== 'string')) throw new TypeError('Invalid data operation')
  return item as DataOperation
}

const envelope = { parse(value: unknown) { return operation((value as { operation?: unknown })?.operation) } }
const listEnvelope = { parse(value: unknown) {
  const values = (value as { operations?: unknown })?.operations
  if (!Array.isArray(values)) throw new TypeError('Invalid data operation list')
  return values.map(operation)
} }

export function getDataOperations(base: string, signal?: AbortSignal) {
  return apiRequest(base + '/data-operations', listEnvelope, { signal })
}

async function pause(signal?: AbortSignal) {
  signal?.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', cancel); resolve() }, 1000)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

const grantSchema = { parse(value: unknown) {
  const grant = value as { id?: unknown; ticket?: unknown } | null
  if (!grant || typeof grant.id !== 'string' || !/^[a-f0-9-]{36}$/.test(grant.id) ||
      typeof grant.ticket !== 'string' || !/^[a-f0-9-]{36}\.[1-9][0-9]{0,15}\.[A-Za-z0-9_-]{43}$/.test(grant.ticket))
    throw new TypeError('Invalid data operation ticket')
  return { id: grant.id, ticket: grant.ticket }
} }

export async function remoteDataMutation<T>(base: string, path: string, schema: { parse(value: unknown): T }, init: RequestInit) {
  const { signal } = init
  const { id, ticket } = await apiRequest(base + '/data-operations/ticket', grantSchema, { method: 'POST', body: '{}', signal })
  const headers = new Headers(init.headers)
  headers.set('Idempotency-Key', id)
  headers.set('X-MMS-Data-Ticket', ticket)
  const getReceipt = () => apiRequest(base + '/data-operations/' + encodeURIComponent(id), envelope, { signal })
  let receipt: DataOperation | undefined
  try { receipt = await apiRequest(base + path, envelope, { ...init, headers }) }
  catch (error) {
    if (error instanceof ApiRequestError && (error.code === 'DATA_TICKET_REQUIRED' || error.code === 'DATA_TICKET_STALE' || error.code === 'DATA_JOURNAL_RECOVERY_REQUIRED'))
      throw new ApiRequestError(error.status, dataOperationErrorText(error.code), error.code, error.kind, error.requestId)
    if (signal?.aborted || (error instanceof ApiRequestError && error.status > 0 && error.status < 500)) throw error
    // A disconnected browser may miss the POST response even though the node
    // accepted it. Only look up the receipt; never send another mutation here.
  }
  // The official installer may take longer than an ordinary configuration write.
  // Read only the original receipt; never resubmit on timeout or reconnection.
  const polls = path === '/software/replace' ? 3600 : 120
  for (let attempt = 0; attempt < polls; attempt++) {
    if (receipt && receipt.id !== id) throw apiInvalidResponseError()
    if (receipt?.state === 'succeeded') {
      if ((receipt.result as { recovered?: unknown } | null)?.recovered === true) throw new DataOperationRecovered()
      try { return schema.parse(receipt.result) }
      catch { throw apiInvalidResponseError() }
    }
    if (receipt?.state === 'failed') {
      const code = receipt.error
      throw new ApiRequestError(409, dataOperationErrorText(code), code, 'conflict')
    }
    if (receipt?.state === 'uncertain') break
    await pause(signal ?? undefined)
    try { receipt = await getReceipt() }
    catch (error) {
      if (signal?.aborted || (error instanceof ApiRequestError && [401, 403].includes(error.status))) throw error
    }
  }
  throw new Error(translateText('The node did not confirm the result. Check node operations before trying again.', currentLocale()) + ' · ' + id)
}
