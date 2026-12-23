import { remoteDataMutation } from './remote-data-operations'
import { backupPolicySchema, backupPolicyPreviewSchema, backupInventorySchema, backupDeleteResultSchema } from '@mmsmanager/shared'
import {
  javaRuntimeListSchema,
  javaRuntimeSchema,
  installCatalogSchema,
  installOperationListSchema,
  installOperationResultSchema,
  localServerListSchema,
  serverAccessAdminResultSchema,
  serverAccessSelfResultSchema,
  serverAccessUpdateSchema,
  serverImportPreviewSchema,
  serverImportResultSchema,
  serverMetadataUpdateSchema,
  serverInventorySchema,
  unregisteredServerListSchema,
  serverRegistrationRestoreResultSchema,
  serverRegistrationDiscardRequestSchema,
  serverRegistrationDiscardResultSchema,
  serverSoftwareDetectionResultSchema,
  serverSoftwareCorrectionRequestSchema,
  serverSoftwareChangeRequestSchema,
  serverSoftwareChangeResultSchema,
  serverSoftwareCorrectionResultSchema,
  serverSoftwareRollbackResultSchema,
  serverConsoleResponseSchema,
  serverConsoleSessionsResponseSchema,
  serverRuntimeResultSchema,
  serverRuntimeSettingsResultSchema,
  serverAutomationResultSchema,
  serverStatusResultSchema,
  dashboardPlayerSummaryResultSchema,
  serverPlayerListResultSchema,
  serverPlayerActionResultSchema,
  serverPropertiesResultSchema,
  serverModsInventoryResultSchema,
  serverJarUploadPreviewSchema,
  serverJarUploadResultSchema,
  serverFileListSchema,
  serverFileReadSchema,
  serverFileTrashListSchema,
  serverFileTrashResultSchema,
  serverFileRecoveryListSchema,
  serverPropertiesRestorePreviewResultSchema,
  serverPropertiesRestoreResultSchema,
  serverWorldsResultSchema,
  worldRenameResultSchema, worldTrashListSchema, worldTrashResultSchema,
  serverBackupsResultSchema,
  serverBackupCreateResultSchema,
  serverBackupPreviewResultSchema,
  serverBackupRestoreResultSchema,
  serverHistoryCalendarResultSchema,
  serverHistoryDayResultSchema,
  serverZipImportUploadResultSchema,
  serverZipImportPublishSchema,
  serverZipImportPublishResultSchema,
  serverRemovalRequestSchema,
  serverRemovalRetrySchema,
  serverRemovalOperationListSchema,
  serverRemovalResultSchema,
  nativeLoaderCorrectionPreviewResultSchema,
  nativeLoaderCorrectionRequestSchema,
  nativeLoaderCorrectionResultSchema,
} from '@mmsmanager/shared'
import type { JavaRuntime, LocalServerSummary, ServerImportPreview, ServerInventory, UnregisteredServer, ServerConsoleResponse, ServerConsoleSession, ServerRuntime, ServerRuntimeSettings, ServerRuntimeSettingsUpdate, ServerAutomation, ServerAutomationUpdate, ServerRestartScheduleUpdate, ServerStatus, ServerPlayerList, ServerPlayerAction, ServerPlayerActionResult, ServerPropertiesResponse, ServerPropertiesRestorePreview, ServerPropertiesUpdate, ServerFileList, ServerFileRead, ServerFileRecovery, ServerFileTrash, ServerWorlds, ServerHistoryCalendar, ServerHistoryDay, ServerHistoryScope, ServerBackupsInventory, ServerBackup, ServerBackupPreview, ServerBackupRestoreResult, ServerMetadataUpdate, ServerAccessPermissions, ServerAccessGrantUser, ServerZipImportPreview, ServerRemovalOperation, NativeLoaderCorrectionPreview } from '@mmsmanager/shared'
import type { DashboardPlayerSummary, InstallCatalog, InstallOperation, InstallSoftware, ServerInstallRequest, ServerSoftwareChangeRequest, ServerSoftwareCorrectionRequest, ServerSoftwareDetection } from '@mmsmanager/shared'
import type { ServerModsInventory, ServerJarUploadPreview } from '@mmsmanager/shared'
import { apiCsrfToken, apiErrorFromPayload, apiInvalidResponseError, apiNetworkError, apiRequest, apiRequestHeaders, apiRequestResponse, reportSessionExpiry } from './client'

function request<T>(url: string, schema: { parse: (value: unknown) => T }, init: RequestInit = {}): Promise<T> {
  return apiRequest(url, schema, init)
}

export async function getLocalServers(signal?: AbortSignal): Promise<LocalServerSummary[]> {
  const response = await request('/api/v1/servers', localServerListSchema, { signal })
  return response.servers
}

export async function uploadServerZip(file: File, onProgress: (loaded: number, total: number | null) => void, signal?: AbortSignal): Promise<ServerZipImportPreview> {
  const path = '/api/v1/admin/server-imports/zip'
  const form = new FormData()
  form.append('archive', file, file.name)
  const headers = apiRequestHeaders(path, { method: 'POST', body: form })
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const onAbort = () => xhr.abort()
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    xhr.open('POST', path)
    xhr.withCredentials = true
    headers.forEach((value, key) => xhr.setRequestHeader(key, value))
    xhr.upload.onprogress = (event) => onProgress(event.loaded, event.lengthComputable ? event.total : null)
    xhr.onerror = () => { cleanup(); reject(apiNetworkError('The ZIP upload could not reach the local API.')) }
    xhr.onabort = () => { cleanup(); reject(new DOMException('Upload cancelled.', 'AbortError')) }
    xhr.onload = () => {
      cleanup()
      reportSessionExpiry(xhr.status, path)
      let payload: unknown
      try { payload = JSON.parse(xhr.responseText) } catch { payload = null }
      if (xhr.status < 200 || xhr.status >= 300) { reject(apiErrorFromPayload(xhr.status, payload, undefined, xhr.getResponseHeader('x-mms-request-id'))); return }
      try { resolve(serverZipImportUploadResultSchema.parse(payload).preview) }
      catch { reject(apiInvalidResponseError()) }
    }
    if (signal?.aborted) { xhr.abort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    xhr.send(form)
  })
}

export async function publishServerZip(input: {
  token: string; name: string; javaPath: string; minMemoryMb: number; maxMemoryMb: number;
  acceptEula: boolean; trustExecutable: true; startAfterImport: boolean
}): Promise<{ server: LocalServerSummary; started: boolean; startError: string | null }> {
  const parsed = serverZipImportPublishSchema.parse(input)
  return request('/api/v1/admin/server-imports/' + encodeURIComponent(parsed.token) + '/publish', serverZipImportPublishResultSchema, {
    method: 'POST', body: JSON.stringify(parsed),
  })
}

export async function removeLocalServer(serverId: string, input: { mode: 'unregister' | 'permanent'; confirmation: string }): Promise<ServerRemovalOperation> {
  const parsed = serverRemovalRequestSchema.parse(input)
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/remove`, serverRemovalResultSchema, { method: 'POST', body: JSON.stringify(parsed) })
  return response.operation
}

export async function getServerRemovalHistory(signal?: AbortSignal): Promise<ServerRemovalOperation[]> {
  const response = await request('/api/v1/admin/server-removals', serverRemovalOperationListSchema, { signal })
  return response.operations
}

export async function retryServerRemoval(id: string, confirmation: string): Promise<ServerRemovalOperation> {
  const body = serverRemovalRetrySchema.parse({ confirmation })
  const response = await request(`/api/v1/admin/server-removals/${encodeURIComponent(id)}/retry`, serverRemovalResultSchema, { method: 'POST', body: JSON.stringify(body) })
  return response.operation
}

export async function getMyServerAccess(serverId: string, signal?: AbortSignal): Promise<{ administrator: boolean; permissions: ServerAccessPermissions }> {
  return request(`/api/v1/servers/${encodeURIComponent(serverId)}/access`, serverAccessSelfResultSchema, { signal })
}

export async function getServerAccessUsers(serverId: string, signal?: AbortSignal): Promise<ServerAccessGrantUser[]> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/access`, serverAccessAdminResultSchema, { signal })
  return response.users
}

export async function updateServerAccess(serverId: string, userId: string, permissions: ServerAccessPermissions): Promise<ServerAccessGrantUser[]> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/access`, serverAccessAdminResultSchema, {
    method: 'PUT', body: JSON.stringify(serverAccessUpdateSchema.parse({ userId, permissions })),
  })
  return response.users
}

export async function getServerStatus(serverId: string, signal?: AbortSignal): Promise<ServerStatus> {
  const response = await request('/api/v1/servers/' + encodeURIComponent(serverId) + '/status', serverStatusResultSchema, { signal })
  return response.status
}

export async function getDashboardPlayerSummary(signal?: AbortSignal): Promise<DashboardPlayerSummary> {
  const response = await request('/api/v1/dashboard/players', dashboardPlayerSummaryResultSchema, { signal })
  return response.summary
}

export async function getAuthoritativePlayers(serverId: string, signal?: AbortSignal): Promise<ServerPlayerList> {
  const response = await request('/api/v1/admin/servers/' + encodeURIComponent(serverId) + '/players', serverPlayerListResultSchema, { signal })
  return response.players
}

export async function sendPlayerAction(serverId: string, action: ServerPlayerAction, username: string | null): Promise<ServerPlayerActionResult> {
  return request('/api/v1/admin/servers/' + encodeURIComponent(serverId) + '/player-actions', serverPlayerActionResultSchema, { method: 'POST', body: JSON.stringify(username === null ? { action } : { action, username }) })
}

export function getServerInventory(signal?: AbortSignal): Promise<ServerInventory> {
  return request('/api/v1/admin/servers', serverInventorySchema, { signal })
}

export async function getUnregisteredServers(signal?: AbortSignal): Promise<UnregisteredServer[]> {
  const response = await request('/api/v1/admin/servers/unregistered', unregisteredServerListSchema, { signal })
  return response.servers
}

export function restoreUnregisteredServer(serverId: string): Promise<{ ok: true; serverId: string }> {
  return request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/restore-registration`, serverRegistrationRestoreResultSchema, { method: 'POST', body: JSON.stringify({}) })
}

export function discardUnregisteredRegistration(serverId: string, confirmation: string): Promise<{ ok: true; serverId: string; registrationDiscardedAt: string }> {
  const body = serverRegistrationDiscardRequestSchema.parse({ confirmation })
  return request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/registration`, serverRegistrationDiscardResultSchema, { method: 'DELETE', body: JSON.stringify(body) })
}

export async function getServerSoftwareDetection(serverId: string, signal?: AbortSignal): Promise<ServerSoftwareDetection> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/software`, serverSoftwareDetectionResultSchema, { signal })
  return response.detection
}

export function correctServerSoftwareRegistration(serverId: string, input: ServerSoftwareCorrectionRequest) {
  const body = serverSoftwareCorrectionRequestSchema.parse(input)
  return request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/software/registration`, serverSoftwareCorrectionResultSchema, { method: 'PATCH', body: JSON.stringify(body) })
}

export function replaceServerSoftware(serverId: string, input: ServerSoftwareChangeRequest) {
  const body = serverSoftwareChangeRequestSchema.parse(input)
  return request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/software`, serverSoftwareChangeResultSchema, { method: 'POST', body: JSON.stringify(body) })
}

export function rollbackServerSoftware(serverId: string, confirmation: string) {
  const body = serverRegistrationDiscardRequestSchema.parse({ confirmation })
  return request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/software/rollback`, serverSoftwareRollbackResultSchema, { method: 'POST', body: JSON.stringify(body) })
}

export function inspectServerImport(path: string): Promise<ServerImportPreview> {
  return request('/api/v1/admin/servers/import/inspect', serverImportPreviewSchema, { method: 'POST', body: JSON.stringify({ path }) })
}

export function registerServerImport(input: { path: string; name: string; minMemoryMb: number; maxMemoryMb: number }): Promise<{ server: LocalServerSummary }> {
  return request('/api/v1/admin/servers/import', serverImportResultSchema, { method: 'POST', body: JSON.stringify(input) })
}

export async function updateServerMetadata(serverId: string, input: ServerMetadataUpdate): Promise<LocalServerSummary> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/metadata`, serverImportResultSchema, { method: 'PATCH', body: JSON.stringify(serverMetadataUpdateSchema.parse(input)) })
  return response.server
}

export async function inspectManagedNativeLoader(serverId: string, signal?: AbortSignal): Promise<NativeLoaderCorrectionPreview> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/native-loader-detection`, nativeLoaderCorrectionPreviewResultSchema, { signal })
  return response.detection
}

export async function correctManagedNativeLoader(serverId: string, input: Pick<NativeLoaderCorrectionPreview, 'software' | 'version' | 'loaderVersion'>): Promise<{ serverId: string; software: 'forge' | 'neoforge'; version: string }> {
  const body = nativeLoaderCorrectionRequestSchema.parse(input)
  return request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/native-loader-correction`, nativeLoaderCorrectionResultSchema, { method: 'POST', body: JSON.stringify(body) })
}

export async function getJavaRuntimes(signal?: AbortSignal): Promise<JavaRuntime[]> {
  const response = await request('/api/v1/admin/java', javaRuntimeListSchema, { signal })
  return response.runtimes
}

export async function scanJavaRuntimes(): Promise<JavaRuntime[]> {
  const response = await request('/api/v1/admin/java/scan', javaRuntimeListSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.runtimes
}

export function probeJavaRuntime(path: string): Promise<JavaRuntime> {
  return request('/api/v1/admin/java/probe', javaRuntimeSchema, { method: 'POST', body: JSON.stringify({ path }) })
}

export function getInstallCatalog(software: InstallSoftware, version?: string, signal?: AbortSignal, loaderVersion?: string, installerVersion?: string): Promise<InstallCatalog> {
  const query = new URLSearchParams({ software })
  if (version) query.set('version', version)
  if (loaderVersion) query.set('loaderVersion', loaderVersion)
  if (installerVersion) query.set('installerVersion', installerVersion)
  return request(`/api/v1/admin/server-installs/catalog?${query}`, installCatalogSchema, { signal })
}

export async function listInstallOperations(signal?: AbortSignal): Promise<InstallOperation[]> {
  const response = await request('/api/v1/admin/server-installs', installOperationListSchema, { signal })
  return response.operations
}

export async function createServerInstall(input: ServerInstallRequest): Promise<InstallOperation> {
  const response = await request('/api/v1/admin/server-installs', installOperationResultSchema, { method: 'POST', body: JSON.stringify(input) })
  return response.operation
}

export async function getServerInstall(operationId: string, signal?: AbortSignal): Promise<InstallOperation> {
  const response = await request(`/api/v1/admin/server-installs/${encodeURIComponent(operationId)}`, installOperationResultSchema, { signal })
  return response.operation
}

export async function cancelServerInstall(operationId: string): Promise<InstallOperation> {
  const response = await request(`/api/v1/admin/server-installs/${encodeURIComponent(operationId)}/cancel`, installOperationResultSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.operation
}

export async function getServerRuntime(serverId: string, signal?: AbortSignal): Promise<ServerRuntime> {
  const response = await request(`/api/v1/servers/${encodeURIComponent(serverId)}/runtime`, serverRuntimeResultSchema, { signal })
  return response.runtime
}

export async function getServerRuntimeSettings(serverId: string, signal?: AbortSignal): Promise<ServerRuntimeSettings> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/runtime-settings`, serverRuntimeSettingsResultSchema, { signal })
  return response.settings
}

export async function updateServerRuntimeSettings(serverId: string, input: ServerRuntimeSettingsUpdate): Promise<ServerRuntimeSettings> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/runtime-settings`, serverRuntimeSettingsResultSchema, { method: 'PUT', body: JSON.stringify(input) })
  return response.settings
}

export async function getServerAutomation(serverId: ManagedFilesTarget, signal?: AbortSignal): Promise<ServerAutomation> {
  const response = await request(`${managedFilesBase(serverId)}/automation`, serverAutomationResultSchema, { signal })
  return response.automation
}

export async function updateServerAutomation(serverId: ManagedFilesTarget, input: ServerAutomationUpdate): Promise<ServerAutomation> {
  const response = await dataMutation(serverId, '/automation', serverAutomationResultSchema, { method: 'PUT', body: JSON.stringify(input) })
  return response.automation
}

export async function updateServerRestartSchedule(serverId: ManagedFilesTarget, input: ServerRestartScheduleUpdate): Promise<ServerAutomation> {
  const response = await dataMutation(serverId,typeof serverId==="string"?"/automation/restart-schedule":"/automation/restart", serverAutomationResultSchema, { method: 'PUT', body: JSON.stringify(input) })
  return response.automation
}

export async function acknowledgeServerAutomationJob(serverId: ManagedFilesTarget, jobId: string): Promise<ServerAutomation> {
  const response = await dataMutation(serverId,`/automation/jobs/${encodeURIComponent(jobId)}/acknowledge`, serverAutomationResultSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.automation
}

export async function getServerBackups(serverId: ManagedFilesTarget, signal?: AbortSignal): Promise<ServerBackupsInventory> {
  return request(`${managedFilesBase(serverId)}/backups`, serverBackupsResultSchema, { signal })
}

export async function createServerBackup(serverId: ManagedFilesTarget): Promise<ServerBackup> {
  const response = await dataMutation(serverId, '/backups', serverBackupCreateResultSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.backup
}

export async function previewServerBackup(serverId: ManagedFilesTarget, backupId: string): Promise<ServerBackupPreview> {
  const response = await request(`${managedFilesBase(serverId)}/backups/${encodeURIComponent(backupId)}/preview`, serverBackupPreviewResultSchema)
  return response.preview
}

export async function restoreServerBackup(serverId: ManagedFilesTarget, backupId: string, confirmation: string): Promise<ServerBackupRestoreResult> {
  return dataMutation(serverId, `/backups/${encodeURIComponent(backupId)}/restore`, serverBackupRestoreResultSchema, { method: 'POST', body: JSON.stringify({ confirmation }) })
}

export async function downloadServerBackup(serverId: ManagedFilesTarget, backupId: string): Promise<Blob> {
  const response = await apiRequestResponse(`${managedFilesBase(serverId)}/backups/${encodeURIComponent(backupId)}/download`, {
    method: 'GET', headers: { accept: 'application/octet-stream' },
  })
  return response.blob()
}

export async function getServerConsoleSessions(serverId: string, signal?: AbortSignal,nodeId?:string): Promise<ServerConsoleSession[]> {
  const response = await request(nodeId ? remoteWorkspaceBase(nodeId,serverId)+'/sessions' : `/api/v1/servers/${encodeURIComponent(serverId)}/console/sessions`, serverConsoleSessionsResponseSchema, { signal })
  return response.sessions
}

export const remoteWorkspaceBase = (nodeId:string,serverId:string) => '/api/v1/admin/nodes/'+encodeURIComponent(nodeId)+'/servers/'+encodeURIComponent(serverId)+'/workspace'
export async function getServerConsole(serverId: string, options: { after?: number; before?: number; sessionId?: string; limit?: number; signal?: AbortSignal;search?:string;severity?:string } = {},nodeId?:string): Promise<ServerConsoleResponse> {
  const query = new URLSearchParams({ limit: String(nodeId ? Math.min(options.limit??24,24) : options.limit ?? 200) })
  if(nodeId && options.search)query.set('search',options.search)
  if(nodeId && options.severity)query.set('severity',options.severity)
  if (options.after !== undefined) query.set('after', String(options.after))
  if (options.before !== undefined) query.set('before', String(options.before))
  if (options.sessionId) query.set('sessionId', options.sessionId)
  return request(nodeId ? remoteWorkspaceBase(nodeId,serverId)+'/logs?'+query : `/api/v1/servers/${encodeURIComponent(serverId)}/console?${query}`, serverConsoleResponseSchema, { signal: options.signal })
}

export async function startLocalServer(serverId: string): Promise<ServerRuntime> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/start`, serverRuntimeResultSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.runtime
}

export async function stopLocalServer(serverId: string): Promise<ServerRuntime> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/stop`, serverRuntimeResultSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.runtime
}

export async function restartLocalServer(serverId: string): Promise<ServerRuntime> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/restart`, serverRuntimeResultSchema, {
    method: 'POST', body: JSON.stringify({}), signal: AbortSignal.timeout(125_000),
  })
  return response.runtime
}

export async function confirmLocalServerStopped(serverId: string): Promise<ServerRuntime> {
  const response = await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/confirm-stopped`, serverRuntimeResultSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.runtime
}

export async function sendLocalServerCommand(serverId: string, command: string): Promise<void> {
  await request(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/console`, { parse: () => undefined }, { method: 'POST', body: JSON.stringify({ command }) })
}

export type { TransferDetail } from './remote-file-transfer'
import type { PickedFile, TransferProgress } from './remote-file-transfer'

export type ManagedFilesTarget = string | { nodeId: string; serverId: string }

export function managedFilesBase(target: ManagedFilesTarget): string {
  return typeof target === 'string'
    ? `/api/v1/admin/servers/${encodeURIComponent(target)}`
    : `/api/v1/admin/nodes/${encodeURIComponent(target.nodeId)}/servers/${encodeURIComponent(target.serverId)}`
}

export async function getServerProperties(serverId: ManagedFilesTarget, signal?: AbortSignal): Promise<ServerPropertiesResponse> {
  const response = await request(`${managedFilesBase(serverId)}/properties`, serverPropertiesResultSchema, { signal })
  return response.properties
}

export type ServerPropertiesConfirmations = {
  confirmOnlineModeChange?: boolean
  confirmLevelNameChange?: boolean
  confirmWorldGenerationChange?: boolean
  confirmResourcePackChange?: boolean
  confirmGamePortChange?: boolean
}

export async function updateServerProperties(
  serverId: ManagedFilesTarget,
  update: ServerPropertiesUpdate,
  expectedSha256: string,
  advancedProperties: Record<string, string> = {},
  confirmations: ServerPropertiesConfirmations = {},
): Promise<ServerPropertiesResponse> {
  const response = await request(`${managedFilesBase(serverId)}/properties`, serverPropertiesResultSchema, {
    method: 'PATCH', body: JSON.stringify({ ...update, advancedProperties, expectedSha256, ...confirmations }),
  })
  return response.properties
}

export async function previewServerPropertiesRestore(serverId: ManagedFilesTarget, backupId: string): Promise<ServerPropertiesRestorePreview> {
  const response = await request(`${managedFilesBase(serverId)}/properties/backups/${encodeURIComponent(backupId)}/preview`, serverPropertiesRestorePreviewResultSchema)
  return response.preview
}

export async function restoreServerProperties(serverId: ManagedFilesTarget, backupId: string, expectedCurrentSha256: string): Promise<{ properties: ServerPropertiesResponse; recoveryBackupId: string | null }> {
  return request(`${managedFilesBase(serverId)}/properties/backups/${encodeURIComponent(backupId)}/restore`, serverPropertiesRestoreResultSchema, { method: 'POST', body: JSON.stringify({ expectedCurrentSha256 }) })
}

export async function getServerWorlds(serverId: ManagedFilesTarget, signal?: AbortSignal): Promise<ServerWorlds> {
  return (await request(`${managedFilesBase(serverId)}/worlds`, serverWorldsResultSchema, { signal })).worlds
}
export function renameServerWorld(serverId: string, source: string, destination: string, confirmation: string, signal: AbortSignal) {
  return request(`${managedFilesBase(serverId)}/worlds/rename`, worldRenameResultSchema, {
    method: 'POST', body: JSON.stringify({ source, destination, confirmation }), signal,
  })
}

export async function getServerHistoryCalendar(scope: ServerHistoryScope, year: number, month: number, signal?: AbortSignal): Promise<ServerHistoryCalendar> {
  const query = new URLSearchParams({ scope, year: String(year), month: String(month) })
  return (await request('/api/v1/admin/server-history/calendar?' + query, serverHistoryCalendarResultSchema, { signal })).calendar
}

export async function getServerHistoryDay(scope: ServerHistoryScope, date: string, signal?: AbortSignal): Promise<ServerHistoryDay> {
  const query = new URLSearchParams({ scope, date })
  return (await request('/api/v1/admin/server-history/day?' + query, serverHistoryDayResultSchema, { signal })).day
}

export async function getServerFiles(serverId: ManagedFilesTarget, path = '', signal?: AbortSignal, rootHints = false): Promise<ServerFileList> {
  const query = new URLSearchParams({ path })
  return request(`${managedFilesBase(serverId)}/files?${query}`, serverFileListSchema, { signal, ...(rootHints && typeof serverId!=='string' && {headers:{accept:'application/json; profile=mms-node-file-inventory-v2'}}) })
}

export async function readServerFile(serverId: ManagedFilesTarget, path: string): Promise<ServerFileRead> {
  const query = new URLSearchParams({ path })
  return request(`${managedFilesBase(serverId)}/files/read?${query}`, serverFileReadSchema)
}

export async function createServerFile(serverId: ManagedFilesTarget, path: string, kind: 'file' | 'folder', text?: string): Promise<ServerFileList> {
  return request(`${managedFilesBase(serverId)}/files/create`, serverFileListSchema, { method: 'POST', body: JSON.stringify(text === undefined ? { path, kind } : { path, kind, text }) })
}

export async function renameServerFile(serverId: ManagedFilesTarget, path: string, newName: string): Promise<ServerFileList> {
  return request(`${managedFilesBase(serverId)}/files/rename`, serverFileListSchema, { method: 'POST', body: JSON.stringify({ path, newName }) })
}

export async function moveServerFile(serverId: ManagedFilesTarget, sourcePath: string, destinationDirectory: string): Promise<ServerFileList> {
  return request(`${managedFilesBase(serverId)}/files/move`, serverFileListSchema, { method: 'POST', body: JSON.stringify({ sourcePath, destinationDirectory }) })
}

export async function copyServerFile(target: Exclude<ManagedFilesTarget, string>, sourcePath: string, destinationDirectory: string): Promise<ServerFileList> {
  return request(`${managedFilesBase(target)}/files/copy`, serverFileListSchema, {
    method: 'POST', body: JSON.stringify({ sourcePath, destinationDirectory }),
  })
}

export async function trashServerFile(serverId: ManagedFilesTarget, path: string): Promise<{ item: ServerFileTrash; inventory: ServerFileList }> {
  return request(`${managedFilesBase(serverId)}/files`, serverFileTrashResultSchema, { method: 'DELETE', body: JSON.stringify(typeof serverId === 'string' ? { path } : { path, confirm: true }) })
}

export async function getServerFileTrash(serverId: ManagedFilesTarget): Promise<ServerFileTrash[]> {
  const response = await request(`${managedFilesBase(serverId)}/files/trash`, serverFileTrashListSchema)
  return response.items
}

export async function restoreTrashedServerFile(serverId: ManagedFilesTarget, id: string): Promise<ServerFileList> {
  return request(`${managedFilesBase(serverId)}/files/trash/${encodeURIComponent(id)}/restore`, serverFileListSchema, { method: 'POST', body: JSON.stringify({ id }) })
}

export async function saveServerFileText(serverId: ManagedFilesTarget, path: string, text: string, expectedSha256: string): Promise<ServerFileRead> {
  return request(`${managedFilesBase(serverId)}/files`, serverFileReadSchema, { method: 'PUT', body: JSON.stringify({ path, text, expectedSha256 }) })
}

export async function getServerFileRecoveries(serverId: ManagedFilesTarget, path: string): Promise<ServerFileRecovery[]> {
  const query = new URLSearchParams({ path })
  const response = await request(`${managedFilesBase(serverId)}/files/recoveries?${query}`, serverFileRecoveryListSchema)
  return response.items
}

export async function restoreServerFileRecovery(serverId: ManagedFilesTarget, id: string, expectedCurrentSha256: string): Promise<ServerFileRead> {
  return request(`${managedFilesBase(serverId)}/files/recoveries/${encodeURIComponent(id)}/restore`, serverFileReadSchema, { method: 'POST', body: JSON.stringify({ expectedCurrentSha256 }) })
}

export async function getServerMods(serverId: ManagedFilesTarget, signal?: AbortSignal): Promise<ServerModsInventory> {
  const response = await request((typeof serverId === 'string' ? `/api/v1/servers/${encodeURIComponent(serverId)}/mods` : `${managedFilesBase(serverId)}/mods`), serverModsInventoryResultSchema, { signal })
  return response.mods
}

export type ServerFileUploadItem = { file: File; relativePath: string }
export type ServerFileUploadRequest = { promise: Promise<ServerFileList>; cancel: () => void }

export function uploadServerFiles(
  serverId: ManagedFilesTarget,
  directory: string,
  files: ServerFileUploadItem[],
  directories: string[],
  onProgress: TransferProgress,
): ServerFileUploadRequest {
  if (typeof serverId !== 'string') {
    const controller = new AbortController()
    const promise = import('./remote-file-transfer').then(async ({ uploadRemoteFile }) => {
      if (!files.length || directories.length || files.some((item) => item.relativePath.includes('/') || item.relativePath.includes('\\'))) {
        throw new Error('Create folders first, then upload files to the open folder.')
      }
      let result: ServerFileList | undefined
      for (let index = 0; index < files.length; index += 1) {
        controller.signal.throwIfAborted()
        const item = files[index]!
        const target = directory ? `${directory}/${item.relativePath}` : item.relativePath
        result = await uploadRemoteFile(managedFilesBase(serverId), target, item.file, controller.signal,
          (percent, detail) => onProgress(Math.floor((index + percent / 100) * 100 / files.length), detail))
      }
      onProgress(100)
      return result!
    })
    return { promise, cancel: () => controller.abort() }
  }
  const xhr = new XMLHttpRequest()
  const query = new URLSearchParams({ path: directory })
  const url = `${managedFilesBase(serverId)}/files/upload-batch?${query}`
  xhr.open('POST', url)
  xhr.withCredentials = true
  xhr.timeout = 15 * 60 * 1000
  xhr.setRequestHeader('accept', 'application/json')
  const csrf = apiCsrfToken()
  if (csrf) xhr.setRequestHeader('x-mms-csrf', csrf)
  xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(Math.min(99, Math.round(event.loaded / event.total * 100))) }
  const promise = new Promise<ServerFileList>((resolve, reject) => {
    xhr.onerror = () => reject(apiNetworkError('The file upload could not reach the local API.'))
    xhr.ontimeout = () => reject(new Error('The upload took too long. Refresh the folder to check whether the complete batch was saved.'))
    xhr.onabort = () => reject(new Error('Upload cancelled. Refresh the folder to check whether the complete batch was saved.'))
    xhr.onload = () => {
      reportSessionExpiry(xhr.status, url)
      let raw: unknown = null
      try { raw = JSON.parse(xhr.responseText) as unknown } catch { /* handled as a local API error */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(apiErrorFromPayload(xhr.status, raw, 'The file upload could not be completed.'))
        return
      }
      try { onProgress(100); resolve(serverFileListSchema.parse(raw)) }
      catch { reject(apiInvalidResponseError()) }
    }
    const body = new FormData()
    body.append('manifest', JSON.stringify({ files: files.map((item) => item.relativePath), directories }))
    for (const item of files) body.append('file', item.file, item.relativePath)
    xhr.send(body)
  })
  return { promise, cancel: () => xhr.abort() }
}

export function downloadServerFile(serverId: ManagedFilesTarget, path: string): Promise<void> {
  const query = new URLSearchParams({ path })
  const anchor = document.createElement('a')
  anchor.href = `${managedFilesBase(serverId)}/files/download?${query}`
  if (typeof serverId === 'string') anchor.download = ''
  else {
    // Let the server's attachment header initiate native download. An HTTP
    // error must not be downloaded as if it were the requested content.
    anchor.target = '_blank'
    anchor.rel = 'noopener noreferrer'
  }
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  return Promise.resolve()
}

type SavePicker = Window & { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<PickedFile> }

const SMALL_VERIFIED_DOWNLOAD = 8 * 1024 * 1024
export type PreparedNodeFile = { name: string; blob: Blob }

// Small files (notably plain-text crash reports) need no user-visible destination
// until the entire source is verified. For large files keep the bounded stream or
// native browser path: never accumulate an arbitrary server file in tab memory.
export async function savePreparedNodeFile(prepared: PreparedNodeFile, signal: AbortSignal): Promise<'saved'|'browser'> {
  signal.throwIfAborted()
  const picker = (window as SavePicker).showSaveFilePicker
  if (picker) {
    const handle = await picker.call(window, { suggestedName: prepared.name })
    signal.throwIfAborted()
    const writable = await handle.createWritable()
    await prepared.blob.stream().pipeTo(writable, {signal})
    return 'saved'
  }
  const url = URL.createObjectURL(prepared.blob)
  try {
    const link = document.createElement('a')
    link.href = url; link.download = prepared.name
    document.body.append(link); link.click(); link.remove()
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60_000) }
  return 'browser'
}

export function downloadManagedFile(target: ManagedFilesTarget, path: string, onProgress: TransferProgress, listedBytes?: number | null) {
  if (typeof target !== 'string' && typeof listedBytes === 'number' && Number.isSafeInteger(listedBytes) && listedBytes >= 0 && listedBytes <= SMALL_VERIFIED_DOWNLOAD) {
    const controller = new AbortController()
    const promise = import('./remote-file-transfer').then(async ({downloadVerifiedRemote}) => {
      const parts: ArrayBuffer[] = []
      const picked = { createWritable: async () => new WritableStream<Uint8Array>({
        write(bytes) { parts.push(Uint8Array.from(bytes).buffer) },
        abort() { parts.length = 0 },
      }) }
      await downloadVerifiedRemote(managedFilesBase(target)+'/files/download?'+new URLSearchParams({path}), controller.signal, onProgress, picked, {maxBytes: SMALL_VERIFIED_DOWNLOAD})
      return { name: path.split('/').at(-1) || 'download', blob: new Blob(parts) } satisfies PreparedNodeFile
    })
    return {native:false as const,promise,cancel:()=>controller.abort()}
  }
  const selection = typeof target !== 'string' ? (window as SavePicker).showSaveFilePicker : undefined
  if (!selection) return { native: true as const, promise: downloadServerFile(target, path), cancel: () => undefined }
  const controller = new AbortController()
  // The chooser must open while the original click still has browser activation.
  const destination = selection.call(window, { suggestedName: path.split('/').at(-1) || 'download' })
  const promise = destination.then(async (picked) => {
    const { downloadRemoteFile } = await import('./remote-file-transfer')
    await downloadRemoteFile(managedFilesBase(target), path, controller.signal, onProgress, picked)
  })
  return { native: false as const, promise, cancel: () => controller.abort() }
}

function sendServerJar<T>(serverId: ManagedFilesTarget, suffix: string, file: File, schema: { parse(input: unknown): T }, signal: AbortSignal,
  onProgress: (percent: number) => void): Promise<T> {
  const xhr = new XMLHttpRequest()
  const url = `${managedFilesBase(serverId)}/mods/${suffix}`
  if (signal.aborted) return Promise.reject(signal.reason)
  xhr.open('POST', url)
  xhr.withCredentials = true
  xhr.timeout = 15 * 60 * 1000
  xhr.setRequestHeader('accept', 'application/json')
  const csrf = apiCsrfToken()
  if (csrf) xhr.setRequestHeader('x-mms-csrf', csrf)
  const cancel = () => xhr.abort()
  signal.addEventListener('abort', cancel, { once: true })
  return new Promise<T>((resolve, reject) => {
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.min(99, Math.round(event.loaded / event.total * 100)))
    }
    xhr.onerror = () => reject(apiNetworkError('The mod upload could not reach the local API.'))
    xhr.ontimeout = () => reject(apiErrorFromPayload(408, null, 'The JAR request timed out. Refresh the JAR inventory before retrying.'))
    xhr.onabort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    xhr.onload = () => {
      reportSessionExpiry(xhr.status, url)
      let raw: unknown = null
      try { raw = JSON.parse(xhr.responseText) as unknown } catch { /* handled as a local API error */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(apiErrorFromPayload(xhr.status, raw, 'The mod upload could not be completed.', xhr.getResponseHeader('x-mms-request-id')))
        return
      }
      try {
        const parsed = schema.parse(raw)
        onProgress(100)
        resolve(parsed)
      } catch { reject(apiInvalidResponseError()) }
    }
    const body = new FormData()
    body.append('file', file, file.name)
    xhr.send(body)
  }).finally(() => signal.removeEventListener('abort', cancel))
}

export function previewServerJar(serverId: ManagedFilesTarget, file: File, signal: AbortSignal, onProgress: TransferProgress): Promise<ServerJarUploadPreview & { sha256?: string }> {
  if (typeof serverId !== 'string') return import('./remote-file-transfer')
    .then(({ previewRemoteJar }) => previewRemoteJar(managedFilesBase(serverId), file, signal, onProgress))
  return sendServerJar(serverId, 'preview', file, serverJarUploadPreviewSchema, signal, onProgress)
}

export function installServerJar(serverId: ManagedFilesTarget, file: File, token: string, decision: 'add' | 'replace', signal: AbortSignal, onProgress: TransferProgress) {
  if (typeof serverId !== 'string') return import('./remote-file-transfer')
    .then(({ installRemoteJar }) => installRemoteJar(managedFilesBase(serverId), token, decision, signal, onProgress))
  return sendServerJar(serverId, `install?${new URLSearchParams({ token, decision })}`, file, serverJarUploadResultSchema, signal, onProgress)
}

export function discardPreparedServerJar(target: ManagedFilesTarget, token: string): void {
  if (typeof target === 'string') return
  void import('./remote-file-transfer').then(({ discardRemoteJar }) => discardRemoteJar(managedFilesBase(target), token)).catch(() => undefined)
}

async function modMutation(serverId: ManagedFilesTarget, suffix: string): Promise<ServerModsInventory> {
  const response = await request(`${managedFilesBase(serverId)}/mods/${suffix}`, serverModsInventoryResultSchema, { method: 'POST', body: JSON.stringify({}) })
  return response.mods
}

export function setServerModEnabled(serverId: ManagedFilesTarget, fileName: string, enabled: boolean): Promise<ServerModsInventory> {
  return modMutation(serverId, `${encodeURIComponent(fileName)}/${enabled ? 'enable' : 'disable'}`)
}
export function quarantineServerMod(serverId: ManagedFilesTarget, fileName: string): Promise<ServerModsInventory> {
  return modMutation(serverId, `${encodeURIComponent(fileName)}/quarantine`)
}
export function restoreQuarantinedMod(serverId: ManagedFilesTarget, id: string): Promise<ServerModsInventory> {
  return modMutation(serverId, `quarantine/${encodeURIComponent(id)}/restore`)
}

export async function deleteServerBackup(serverId: ManagedFilesTarget, backupId: string) {
  return dataMutation(serverId, `/backups/${encodeURIComponent(backupId)}/delete`,
    backupDeleteResultSchema, { method: 'POST', body: JSON.stringify({ confirmation: `DELETE ${backupId}` }) })
}
export function getBackupInventory(offset = 0) {
  return request(`/api/v1/admin/backup-inventory?limit=500&offset=${offset}&archived=true`, backupInventorySchema)
}
export async function getBackupPolicy(serverId: ManagedFilesTarget) {
  return request(`${managedFilesBase(serverId)}/backup-policy`, backupPolicySchema)
}
export async function saveBackupPolicy(serverId: ManagedFilesTarget, policy: { skipUnchanged: boolean; exclusions: string[] }) {
  return dataMutation(serverId, '/backup-policy', backupPolicySchema, { method: 'PUT', body: JSON.stringify(policy) })
}

export async function previewBackupPolicy(serverId: ManagedFilesTarget, signal?: AbortSignal) {
  return request(`${managedFilesBase(serverId)}/backup-policy/preview`, backupPolicyPreviewSchema, { signal })
}

export function getWorldTrash(serverId: ManagedFilesTarget, signal?: AbortSignal) {
  return request(`${managedFilesBase(serverId)}/worlds/trash`, worldTrashListSchema, {signal})
}
export function changeWorldTrash(serverId: ManagedFilesTarget, operation: 'move'|'restore'|'purge'|'recover', id: string, body: Record<string,string>) {
  const base = '/worlds/trash'
  return dataMutation(serverId, operation === 'move' ? base : `${base}/${encodeURIComponent(id)}/${operation}`, worldTrashResultSchema, {method:'POST',body:JSON.stringify(body)})
}

function dataMutation<T>(target: ManagedFilesTarget, path: string, schema: { parse(value: unknown): T }, init: RequestInit): Promise<T> {
  const base = managedFilesBase(target)
  return typeof target === 'string' ? request(base + path, schema, init) : remoteDataMutation(base, path, schema, init)
}

export function switchActiveWorld(target: Exclude<ManagedFilesTarget, string>, destination: string, expectedSha256: string, confirmation: string) {
  return dataMutation(target, '/worlds/active', { parse(value: unknown) {
    const id = (value as { safetyBackupId?: unknown })?.safetyBackupId
    if (typeof id !== 'string') throw apiInvalidResponseError()
    return { safetyBackupId: id }
  } }, { method: 'POST', body: JSON.stringify({ destination, expectedSha256, confirmation }) })
}

export function downloadRemoteBackup(target: Exclude<ManagedFilesTarget, string>, backup: Pick<ServerBackup, 'id' | 'archiveSha256'>, onProgress: TransferProgress) {
  const backupId = backup.id
  const url = `${managedFilesBase(target)}/backups/${encodeURIComponent(backupId)}/download`
  const selection = (window as SavePicker).showSaveFilePicker
  if (!selection) {
    const link = document.createElement('a')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    document.body.append(link)
    link.click()
    link.remove()
    return { native: true as const }
  }
  const controller = new AbortController()
  const file = selection.call(window, { suggestedName: `mmsmanager-${target.serverId}-${backupId}.mmsbackup` })
  const promise = file.then(async (picked) => {
    const { downloadVerifiedRemote } = await import('./remote-file-transfer')
    await downloadVerifiedRemote(url, controller.signal, onProgress, picked, { maxBytes: 256 * 1024 ** 3, expectedSha256: backup.archiveSha256 })
  })
  return { native: false as const, promise, cancel: () => controller.abort() }
}
