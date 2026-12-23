import { currentLocale } from '../i18n/catalog'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertTriangle, Archive, ArrowDownToLine, Check, ChevronRight, Copy, FilePlus2, FileText, MoveRight, Folder, FolderPlus, FolderUp, LockKeyhole, PencilLine, RefreshCw, RotateCcw, Square, Trash2, Upload } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useAuth } from '../state/use-auth'
import type { ServerFileEntry, ServerFileList, ServerFileRead, ServerFileRecovery, ServerFileTrash } from '@mmsmanager/shared'
import { copyServerFile, createServerFile, downloadManagedFile, savePreparedNodeFile, getServerFiles, getServerFileRecoveries, getServerFileTrash, restoreServerFileRecovery, restoreTrashedServerFile, uploadServerFiles, moveServerFile, renameServerFile, readServerFile, saveServerFileText, trashServerFile } from '../api/servers'
import type { ServerFileUploadRequest, PreparedNodeFile, TransferDetail } from '../api/servers'
import { formatRate } from '../lib/format'
import { ApiRequestError } from '../api/client'
import { translateText } from '../i18n/catalog'
import { Badge, Button, Card } from '../components/ui'

import { ChunkBoundary } from '../components/chunk-boundary'
import { lazyChunk } from '../lib/load-chunk'
import { LockedDetail } from './server-locked'

const FileCodeEditor = lazyChunk(() => import('../components/file-code-editor'))

type BrowserFileEntry = {
  name: string
  isFile: boolean
  isDirectory: boolean
  file?: (success: (file: File) => void, failure?: (error: DOMException) => void) => void
  createReader?: () => { readEntries: (success: (entries: BrowserFileEntry[]) => void, failure?: (error: DOMException) => void) => void }
}

const uploadErrorText: Record<string, string> = {
  BAD_REQUEST: 'The upload request is invalid.',
  FILE_ALREADY_EXISTS: 'A file or folder with that path already exists. Nothing was overwritten.',
  FILE_BATCH_EMPTY: 'Choose at least one file or folder.',
  FILE_BATCH_LIMIT: 'The upload exceeds its file, folder or total size limit.',
  FILE_BATCH_MISMATCH: 'The selected files did not match the upload list. No files were published.',
  FILE_CONTENT_REJECTED: 'A text file is not valid UTF-8 or exceeds the text limit.',
  FILE_MOUNT_CHECK_UNAVAILABLE: 'Filesystem boundaries could not be checked, so the upload was stopped.',
  FILE_MOUNT_REJECTED: 'Uploads cannot cross a nested filesystem boundary.',
  FILE_NAME_COLLISION: 'Two files or folders have names that collide. Nothing was overwritten.',
  FILE_PATH_REJECTED: 'The upload contains an unsafe or too-deep folder path.',
  FILE_PROTECTED: 'A selected path is protected. Use the dedicated server tools for that item.',
  FILE_TOO_LARGE: 'A file exceeds the configured size limit.',
  FILE_UPLOAD_FAILED: 'The upload could not be completed. Refresh the folder and try again.',
  SERVER_NOT_PANEL_MANAGED: 'Files can only be uploaded to servers managed by MMSManager.',
}

function describeUploadFailure(issue: unknown): { message: string; path: string | null } {
  const candidate = issue as { message?: unknown; code?: unknown }
  const raw = typeof candidate?.message === 'string' ? candidate.message : 'The file upload could not be completed.'
  const code = typeof candidate?.code === 'string' ? candidate.code : ''
  const path = /(?:Upload failed for |File |Folder )“([^”]+)”/.exec(raw)?.[1]
    ?? /“([^”]+)” already exists/.exec(raw)?.[1]
    ?? null
  const english = uploadErrorText[code] ?? raw
  return { message: translateText(english, currentLocale()), path }
}

async function collectDroppedEntries(items: DataTransferItemList, allowDirectories = true): Promise<{ files: { file: File; relativePath: string }[]; directories: string[] }> {
  const files: { file: File; relativePath: string }[] = []
  const directories: string[] = []
  const visit = async (entry: BrowserFileEntry, parent: string): Promise<void> => {
    const relativePath = parent ? `${parent}/${entry.name}` : entry.name
    if (entry.isFile && entry.file) {
      const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject))
      files.push({ file, relativePath })
      return
    }
    if (!entry.isDirectory || !entry.createReader) return
    if (!allowDirectories) throw new Error('Create folders first, then upload files to the open folder.')
    directories.push(relativePath)
    const reader = entry.createReader()
    while (true) {
      const batch = await new Promise<BrowserFileEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch.length) break
      for (const child of batch) await visit(child, relativePath)
    }
  }
  const candidates = Array.from(items)
  for (const item of candidates) {
    const directoryItem = item as DataTransferItem & { webkitGetAsEntry?: () => BrowserFileEntry | null }
    const entry = directoryItem.webkitGetAsEntry?.()
    if (entry) await visit(entry, '')
    else {
      const file = item.getAsFile()
      if (file) files.push({ file, relativePath: file.name })
    }
  }
  return { files, directories }
}

export function LocalFiles({ serverId, remoteNodeId, available = true, serverName, managed, isAdmin, runtimeStatus, canManage, canViewSettings, canEditMemberText=false, protectedSections=[], delegated }: {
  serverId: string; remoteNodeId?: string; available?: boolean; serverName: string; managed: boolean; isAdmin: boolean; runtimeStatus: string; canManage: boolean; canViewSettings: boolean; canEditMemberText?:boolean; protectedSections?: readonly string[]; delegated?: { create: boolean; upload: boolean; rename: boolean; delete: boolean; download: boolean; edit: boolean; fullScope: boolean } }) {
  const canCreate = canManage || delegated?.create === true
  const canUpload = canManage || delegated?.upload === true
  const canRename = canManage || delegated?.rename === true
  const canDelete = canManage || delegated?.delete === true
  const canDownload = delegated?.download ?? true
  const target = useMemo(() => remoteNodeId ? { nodeId: remoteNodeId, serverId } : serverId, [remoteNodeId, serverId])
  const serverHref = remoteNodeId ? `/servers/nodes/${remoteNodeId}/${serverId}` : `/servers/${serverId}`
  const [path, setPath] = useState('')
  const [inventory, setInventory] = useState<ServerFileList | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const userId = useAuth().snapshot?.user.id
  const downloadScope = JSON.stringify([userId, isAdmin, canDownload, delegated?.fullScope, remoteNodeId, serverId, path])
  const [prepared, setPrepared] = useState<{scope:string; file:PreparedNodeFile}|null>(null)
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null)
  const [transferDetail, setTransferDetail] = useState<TransferDetail | undefined>()
  const [uploadError, setUploadError] = useState<{ message: string; path: string | null } | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const [folderPickerSupported, setFolderPickerSupported] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [editor, setEditor] = useState<ServerFileRead | null>(null)
  const [editorText, setEditorText] = useState('')
  const [editorError, setEditorError] = useState<string | null>(null)
  const [editorConflict, setEditorConflict] = useState(false)
  const [editorBusy, setEditorBusy] = useState(false)
  const [recoveries, setRecoveries] = useState<ServerFileRecovery[]>([])
  const [dialog, setDialog] = useState<'file' | 'folder' | 'rename' | 'move' | 'copy' | null>(null)
  const [dialogEntry, setDialogEntry] = useState<ServerFileEntry | null>(null)
  const [dialogName, setDialogName] = useState('')
  const [dialogText, setDialogText] = useState('')
  const [exportOpen, setExportOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [trash, setTrash] = useState<ServerFileTrash[]>([])
  const uploadRequest = useRef<ServerFileUploadRequest | null>(null)
  const downloadRequest = useRef<{ cancel(): void } | null>(null)
  const fileInput = useRef<HTMLInputElement | null>(null)
  const folderInput = useRef<HTMLInputElement | null>(null)

  useEffect(() => { setPrepared(null); return () => downloadRequest.current?.cancel() }, [downloadScope])
  useEffect(() => () => { uploadRequest.current?.cancel(); downloadRequest.current?.cancel() }, [])
  useEffect(() => {
    const input = folderInput.current as (HTMLInputElement & { webkitdirectory?: boolean }) | null
    const supported = Boolean(input && 'webkitdirectory' in input)
    if (input && supported) { input.webkitdirectory = true; input.setAttribute('directory', '') }
    setFolderPickerSupported(supported)
  }, [])

  const reload = useCallback(async (signal?: AbortSignal) => {
    if (!available) { setLoading(false); return }
    setLoading(true)
    try {
      const result = await getServerFiles(target, path, signal, isAdmin)
      if (!signal?.aborted) { setInventory(result); setError(null) }
    } catch (issue) {
      if (!signal?.aborted) { setInventory(null); setError(issue instanceof Error ? issue.message : 'The server folder could not be read.') }
    } finally { if (!signal?.aborted) setLoading(false) }
  }, [available, path, target, isAdmin])
  useEffect(() => { const controller = new AbortController(); void reload(controller.signal); return () => controller.abort() }, [reload])

  // Mutation receipts keep the old strict wire shape. Reload the selected administrator
  // inventory rather than replacing it with a restricted legacy projection.
  async function showMutationList(next: ServerFileList) {
    if (remoteNodeId && isAdmin) await reload()
    else setInventory(next)
  }

  async function openTextFile(entry: Pick<ServerFileEntry, 'path' | 'canRead'>) {
    if (!available || !entry.canRead) return
    setEditorError(null); setEditorConflict(false); setRecoveries([]); setEditorBusy(true)
    try {
      const content = await readServerFile(target, entry.path)
      setEditor(content); setEditorText(content.text ?? '')
      if (canManage && !remoteNodeId && content.contentState === 'editable') {
        try { setRecoveries(await getServerFileRecoveries(target, content.path)) }
        catch (issue) { setEditorError(issue instanceof Error ? issue.message : 'Recovery history could not be loaded.') }
      }
    } catch (issue) { setError(issue instanceof Error ? issue.message : 'The text file could not be opened.') }
    finally { setEditorBusy(false) }
  }

  const canWriteText = (file:string) => canManage || (delegated?.edit && delegated.fullScope) || ((canEditMemberText || delegated?.edit) && /^member-shared\/(?:[a-z0-9_-]+\/){0,8}[a-z0-9_-]+\.txt$/.test(file))

  async function saveTextFile(event: FormEvent) {
    event.preventDefault()
    if (!available || !editor?.sha256 || !canWriteText(editor.path) || editor.contentState !== 'editable') return
    setEditorBusy(true); setEditorError(null); setEditorConflict(false)
    try {
      const updated = await saveServerFileText(target, editor.path, editorText, editor.sha256)
      setEditor(updated); setEditorText(updated.text ?? '')
      if (!remoteNodeId && canManage) setRecoveries(await getServerFileRecoveries(target, updated.path))
      setNotice(remoteNodeId ? tr('File saved.') : `Saved ${updated.path} with a private recovery copy.`)
      await reload()
    } catch (issue) {
      setEditorConflict(issue instanceof ApiRequestError && issue.code === 'FILE_CONFLICT')
      setEditorError(issue instanceof Error ? issue.message : 'The file could not be saved.')
    }
    finally { setEditorBusy(false) }
  }

  async function restoreTextRecovery(recovery: ServerFileRecovery) {
    if (!canManage || editor?.contentState !== 'editable' || !editor.sha256 || !window.confirm(`Restore the saved version of ${recovery.path}? The current text will be kept as another recovery copy.`)) return
    setEditorBusy(true); setEditorError(null)
    try {
      const updated = await restoreServerFileRecovery(target, recovery.id, editor.sha256)
      setEditor(updated); setEditorText(updated.text ?? ''); setRecoveries(await getServerFileRecoveries(target, updated.path))
      setNotice(`Restored a private recovery copy for ${updated.path}.`)
      await reload()
    } catch (issue) { setEditorError(issue instanceof Error ? issue.message : 'The recovery copy could not be restored.') }
    finally { setEditorBusy(false) }
  }

  async function createItem(event: FormEvent) {
    event.preventDefault()
    if (!canCreate) return
    if (!dialog || (dialog !== 'file' && dialog !== 'folder')) return
    const name = dialogName.trim()
    if (!name) return
    setBusy(true); setError(null)
    try {
      const nextPath = path ? `${path}/${name}` : name
      await showMutationList(await createServerFile(target, nextPath, dialog, dialog === 'file' ? dialogText : undefined))
      setNotice(dialog === 'file' ? `Created ${nextPath}.` : `Created folder ${nextPath}.`)
      setDialog(null); setDialogName(''); setDialogText('')
    } catch (issue) { setError(issue instanceof Error ? issue.message : 'The item could not be created.') }
    finally { setBusy(false) }
  }

  async function moveItem(event: FormEvent) {
    event.preventDefault()
    if (!canRename) return
    if (!dialogEntry || !available) return
    setBusy(true); setError(null)
    try {
      const destinationDirectory = remoteNodeId ? dialogName.trim() : dialogName.trim().replace(/^\/+|\/+$/g, '')
      const copying = dialog === 'copy' && typeof target !== 'string'
      const next = copying ? await copyServerFile(target, dialogEntry.path, destinationDirectory)
        : await moveServerFile(target, dialogEntry.path, destinationDirectory)
      await showMutationList(next); setNotice(`${translateText(copying ? 'Copy complete' : 'Move complete', currentLocale())}: ${dialogEntry.name} → ${destinationDirectory || translateText('Server root', currentLocale())}`); setDialog(null); setDialogEntry(null); setDialogName('')
    } catch (issue) { setError(issue instanceof Error ? issue.message : dialog === 'copy' ? 'The item could not be copied.' : 'The item could not be moved.') }
    finally { setBusy(false) }
  }

  async function renameItem(event: FormEvent) {
    event.preventDefault()
    if (!canRename || !dialogEntry || !dialogName.trim()) return
    const newName = dialogName.trim()
    setBusy(true); setError(null)
    try {
      const next = await renameServerFile(target, dialogEntry.path, newName)
      await showMutationList(next); setNotice(`${translateText('Rename complete', currentLocale())}: ${dialogEntry.name} → ${newName}`); setDialog(null); setDialogEntry(null); setDialogName('')
    } catch (issue) { setError(issue instanceof Error ? issue.message : 'The item could not be renamed.') }
    finally { setBusy(false) }
  }

  async function uploadSelection(files: { file: File; relativePath: string }[], directories: string[]) {
    if (!canUpload) return
    if (!files.length && !directories.length) return
    if (remoteNodeId) {
      const limits = inventory?.limits
      if (limits && (files.some((item) => item.file.size > limits.uploadBytes) ||
        files.reduce((total, item) => total + item.file.size, 0) > limits.batchBytes)) {
        setUploadError({ message: tr('The upload exceeds its file, folder or total size limit.'), path: null })
        return
      }
    }
    setTransferDetail(undefined)
    setBusy(true); setProgress(0); setError(null); setNotice(null); setUploadError(null)
    try {
      const request = uploadServerFiles(target, path, files, directories, (percent, detail) => { setProgress(percent); setTransferDetail(detail) })
      uploadRequest.current = request
      await showMutationList(await request.promise)
      setNotice('Upload complete.')
    } catch (issue) {
      setUploadError(remoteNodeId && issue instanceof DOMException && issue.name === 'AbortError'
        ? { message: tr('Upload cancelled. Refresh the folder to check whether the active file was saved.'), path: null }
        : describeUploadFailure(issue))
    } finally {
      uploadRequest.current = null
      setBusy(false); setProgress(null); setTransferDetail(undefined); setDragActive(false)
    }
  }

  function uploadPickedFiles(event: React.ChangeEvent<HTMLInputElement>, kind: 'files' | 'folder') {
    const selected = Array.from(event.currentTarget.files ?? [])
    event.currentTarget.value = ''
    if (!selected.length) {
      if (kind === 'folder') setUploadError({ message: translateText('This folder has no files. Use New folder to create an empty folder.', currentLocale()), path: null })
      return
    }
    const files = selected.map((file) => ({ file, relativePath: kind === 'folder' ? file.webkitRelativePath || file.name : file.name }))
    setUploadError(null)
    void uploadSelection(files, [])
  }

  async function uploadDroppedFiles(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault(); setDragActive(false)
    if (!canUpload || !inventory?.canUpload || runtimeStatus !== 'stopped') return
    try {
      const selected = await collectDroppedEntries(event.dataTransfer.items, !remoteNodeId)
      if (!selected.files.length && !selected.directories.length) {
        setUploadError({ message: translateText('Drop files or folders to upload them.', currentLocale()), path: null })
        return
      }
      void uploadSelection(selected.files, selected.directories)
    } catch (issue) {
      setUploadError(describeUploadFailure(issue))
    }
  }

  function cancelUpload() {
    uploadRequest.current?.cancel()
  }

  async function download(entry: Pick<ServerFileEntry, 'path' | 'name' | 'sizeBytes'>) {
    if (!canDownload || !available || busy || downloadRequest.current) return
    setBusy(true); setPrepared(null); setError(null); setNotice(null); setTransferDetail(undefined)
    try {
      const request = downloadManagedFile(target, entry.path, (percent, detail) => {
        setDownloadProgress(percent); setTransferDetail(detail)
      }, entry.sizeBytes)
      downloadRequest.current = request
      if (!request.native) setDownloadProgress(0)
      const verified = await request.promise
      if (verified) { setPrepared({scope:downloadScope,file:verified}); return }
      setNotice(request.native ? remoteNodeId ? tr('Download handed to the browser. Check its Downloads for the result.') : `Download started for ${entry.name}.` : tr('Download verified and saved.'))
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) setError(issue instanceof Error ? issue.message : tr('The file could not be downloaded.'))
      else setNotice(tr('Download cancelled.'))
    } finally { downloadRequest.current = null; setBusy(false); setDownloadProgress(null); setTransferDetail(undefined) }
  }

  async function savePrepared() {
    if (!prepared || prepared.scope !== downloadScope || !canDownload || busy) return
    const controller = new AbortController()
    downloadRequest.current = {cancel: () => controller.abort()}
    setBusy(true); setError(null)
    try {
      const result = await savePreparedNodeFile(prepared.file, controller.signal)
      if (!controller.signal.aborted) {
        setNotice(result === 'saved' ? tr('Download verified and saved.') : tr('Verified download handed to the browser.'))
        setPrepared(null)
      }
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) setError(issue instanceof Error ? issue.message : tr('The file could not be downloaded.'))
    } finally { downloadRequest.current = null; setBusy(false) }
  }

  async function moveToTrash(entry: ServerFileEntry) {
    if (!available || !canDelete) return
    const noun = entry.kind === 'folder' ? 'folder' : 'file'
    const confirmation = remoteNodeId
      ? (currentLocale() === 'ru' ? `Удалить «${entry.name}» из каталога сервера? Восстановить файл сможет оператор узла.` : `Remove “${entry.name}” from the server? The node operator can recover it.`)
      : `Move ${noun} “${entry.name}” to recoverable trash?`
    if (!window.confirm(confirmation)) return
    setBusy(true); setError(null)
    try { const result = await trashServerFile(target, entry.path); await showMutationList(result.inventory); setNotice(remoteNodeId ? tr('Item removed from the server folder.') : `${entry.name} moved to recoverable trash.`) }
    catch (issue) { setError(issue instanceof Error ? issue.message : 'The item could not be moved to trash.') }
    finally { setBusy(false) }
  }

  async function toggleTrash() {
    if (!trashOpen) {
      try { setTrash(await getServerFileTrash(target)); setError(null) }
      catch (issue) { setError(issue instanceof Error ? issue.message : 'The trash could not be loaded.'); return }
    }
    setTrashOpen((current) => !current)
  }

  async function restoreTrashItem(item: ServerFileTrash) {
    if (!canManage) return
    if (!window.confirm(`Restore “${item.originalPath}” to its original location?`)) return
    setBusy(true); setError(null)
    try {
      const next = await restoreTrashedServerFile(target, item.id)
      setTrash((items) => items.filter((entry) => entry.id !== item.id))
      const parent = item.originalPath.split('/').slice(0, -1).join('/')
      setPath(parent); setInventory(next); setNotice(`Restored ${item.originalPath}.`)
    } catch (issue) { setError(issue instanceof Error ? issue.message : 'The trashed item could not be restored.') }
    finally { setBusy(false) }
  }

  function beginMove(entry: ServerFileEntry, mode: 'move' | 'copy' = 'move') {
    setDialog(mode); setDialogEntry(entry); setDialogName(entry.path.split('/').slice(0, -1).join('/'))
  }

  function beginRename(entry: ServerFileEntry) {
    setDialog('rename'); setDialogEntry(entry); setDialogName(entry.name)
  }

  if (!managed) return <LockedDetail title="Read only folder" text="The file manager is available only for servers created and managed by MMSManager. Imported folders remain unchanged." />
  const parentPath = path.split('/').slice(0, -1).join('/')
  const editable = Boolean(editor?.contentState === 'editable' && editor.sha256 && canWriteText(editor.path))
  const changed = Boolean(editable && editorText.replace(/\r\n|\r/g, '\n') !== editor?.text?.replace(/\r\n|\r/g, '\n'))
  function closeEditor() {
    if (changed && !window.confirm(tr('Discard unsaved edits?'))) return
    setEditor(null); setEditorError(null); setEditorConflict(false)
  }
  async function reloadEditor() {
    if (!editor || (changed && !window.confirm(tr('Discard unsaved edits and reload the file?')))) return
    await openTextFile({ path: editor.path, canRead: true })
  }
  async function copyEditor() {
    try { await navigator.clipboard.writeText(editorText); setNotice(tr('Unsaved text copied.')) }
    catch { setEditorError(tr('Clipboard access is unavailable. Select and copy the text in the editor.')) }
  }
  const tr = (value: string) => translateText(value, currentLocale())
  return <div className="local-files-layout">
    <Card className="local-files-card"><div className="local-files-header"><div><h3>Files</h3></div><div className="local-files-header-actions"><Button icon={RotateCcw} disabled={!available || busy || loading} onClick={() => void reload()}>Refresh</Button>{isAdmin && !remoteNodeId && <Button icon={Archive} disabled={!available || busy} onClick={() => void toggleTrash()}>{trashOpen ? 'Hide trash' : `Trash${inventory?.trashCount ? ` · ${inventory.trashCount}` : ''}`}</Button>}</div></div>
      <div className="local-files-toolbar"><nav className="local-files-breadcrumbs" aria-label="Server folder path"><button type="button" disabled={!available} onClick={() => setPath('')}>Server root</button>{inventory?.breadcrumbs.map((crumb) => <span key={crumb.path}><ChevronRight size={13} /><button type="button" disabled={!available} onClick={() => setPath(crumb.path)}>{crumb.name}</button></span>)}</nav><div className="local-files-actions">{isAdmin && managed && !remoteNodeId && <Button icon={ArrowDownToLine} disabled={busy || runtimeStatus !== 'stopped'} title={runtimeStatus === 'stopped' ? undefined : tr('A full archive can be prepared only while the server is stopped.')} onClick={() => setExportOpen(true)}>{tr('Download server')}</Button>}{canCreate && <><Button icon={FolderPlus} disabled={busy || !inventory?.canCreate || runtimeStatus !== 'stopped'} onClick={() => { setDialog('folder'); setDialogName(''); setDialogText('') }}>New folder</Button><Button icon={FilePlus2} disabled={busy || !inventory?.canCreate || runtimeStatus !== 'stopped'} onClick={() => { setDialog('file'); setDialogName(''); setDialogText('') }}>New text file</Button></>}{canUpload && <><label className={`local-file-upload-button${!inventory?.canUpload || runtimeStatus !== 'stopped' ? ' is-unavailable' : ''}`}><Upload size={15} /><span>Upload files</span><input ref={fileInput} data-testid="server-file-upload-input" type="file" multiple disabled={busy || !inventory?.canUpload || runtimeStatus !== 'stopped'} onChange={(event) => uploadPickedFiles(event, 'files')} /></label>{!remoteNodeId && <label className={`local-file-upload-button${folderPickerSupported && inventory?.canUpload && runtimeStatus === 'stopped' ? '' : ' is-unavailable'}`} aria-disabled={!folderPickerSupported} title={folderPickerSupported ? undefined : 'Folder selection is not supported in this browser. Select multiple files instead.'}><FolderUp size={15} /><span>Upload folder</span><input ref={folderInput} data-testid="server-folder-upload-input" type="file" multiple disabled={busy || !folderPickerSupported || !inventory?.canUpload || runtimeStatus !== 'stopped'} onChange={(event) => uploadPickedFiles(event, 'folder')} /></label>}</>}</div></div>
      {canManage && inventory?.mutationReason && <p className="local-file-picker-note">{tr(inventory.mutationReason)}</p>}
      {!remoteNodeId && !folderPickerSupported && <p className="local-file-picker-note">Folder selection is not supported in this browser. Select multiple files instead.</p>}
      {(progress !== null || downloadProgress !== null) && <div className="local-file-progress" role="status">
        <span>{tr(transferDetail?.phase === 'hashing' ? 'Checking file hash' : transferDetail?.phase === 'checking' ? 'Verifying transfer' : transferDetail?.phase === 'reconnecting' ? 'Waiting to resume transfer' : downloadProgress !== null ? 'Downloading file' : 'Uploading files')}</span>
        <progress max={100} value={progress ?? downloadProgress ?? 0} />
        <strong>{progress ?? downloadProgress}%</strong>
        {transferDetail?.bytesPerSecond != null && <small data-no-translate>{formatRate(transferDetail.bytesPerSecond)}</small>}
        {downloadProgress !== null
          ? <Button icon={Square} onClick={() => downloadRequest.current?.cancel()}>{tr('Cancel download')}</Button>
          : <Button icon={Square} disabled={(progress ?? 0) >= 100} onClick={cancelUpload}>{tr('Cancel upload')}</Button>}
      </div>}
      {error && <div className="local-inline-error" role="alert">{error}<Button icon={RotateCcw} onClick={() => void reload()}>Retry</Button></div>}
      {uploadError && <div className="local-inline-error local-file-upload-error" role="alert"><span>{uploadError.message}</span>{uploadError.path && <code data-no-translate>{uploadError.path}</code>}<Button icon={RotateCcw} onClick={() => { setUploadError(null); void reload() }}>Refresh</Button></div>}
      {prepared && prepared.scope===downloadScope && canDownload && <div className="local-saved-note" role="status"><Check size={15}/><span>{tr('Size and SHA-256 verified.')} <bdi>{prepared.file.name}</bdi></span><Button icon={ArrowDownToLine} disabled={busy} onClick={()=>void savePrepared()}>{tr('Save verified file')}</Button><Button disabled={busy} onClick={()=>setPrepared(null)}>{tr('Cancel')}</Button></div>}
      {remoteNodeId && isAdmin && !path && inventory && inventory.inventoryVersion!==2 && <div className="local-files-limit"><LockKeyhole size={13}/> {tr('This node provides a limited file listing. Update the agent and supervisor for the full administrator inventory.')} {inventory.protectedRoots?.length ? <span>{tr('Protected folders present:')} <bdi>{inventory.protectedRoots.join(', ')}</bdi>. </span> : null} {protectedSections.map(section=><Link className="text-link" style={{marginInlineEnd:'0.6em'}} key={section} aria-label={(currentLocale()==='ru'?'Открыть раздел: ':'Open section: ')+tr(section[0]!.toUpperCase()+section.slice(1))} to={serverHref+'/'+section}>{tr(section[0]!.toUpperCase()+section.slice(1))}</Link>)}</div>}
      {remoteNodeId && isAdmin && inventory?.inventoryVersion===2 && <p className="local-file-picker-note">{tr('Protected items show metadata or open their dedicated section. Private files and unsafe links are hidden.')}</p>}
      {notice && <div className="local-saved-note" role="status"><Check size={15} />{notice}</div>}
      {runtimeStatus === 'running' && <div className="local-file-warning"><RefreshCw size={15} /> The server is running. Saved configuration may be overwritten by the server and may require a restart.</div>}
      <div className="local-file-list-head"><span>Name</span><span>Size</span><span>Last modified</span><span>Actions</span></div>
      {loading ? <div className="local-files-empty"><span className="loading-pulse" /> Loading managed server files…</div> : !inventory ? <div className="local-files-empty"><AlertTriangle size={19} /><strong>Folder unavailable</strong><span>{error ?? 'The server directory could not be read.'}</span></div> : <div className={`local-file-list${dragActive ? ' is-drag-active' : ''}`} onDragEnter={(event) => { if (canUpload && inventory.canUpload && runtimeStatus === 'stopped' && Array.from(event.dataTransfer.types).includes('Files')) setDragActive(true) }} onDragOver={(event) => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); if (canUpload && inventory.canUpload && runtimeStatus === 'stopped') setDragActive(true) } }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false) }} onDrop={(event) => void uploadDroppedFiles(event)}>
        {dragActive && <div className="local-file-drop-message" role="status">Drop files or folders to upload them.</div>}
        {path && <div className="local-file-row local-file-up"><div className="local-file-primary"><span className="local-file-icon"><Folder size={17} /></span><button type="button" disabled={!available} onClick={() => setPath(parentPath)}>Parent folder</button></div><span>—</span><span>—</span><span /> </div>}
        {inventory.entries.filter(entry=>isAdmin || !entry.nodeView).map((entry) => <div className="local-file-row" key={entry.path}>
          <div className="local-file-primary"><span className={`local-file-icon ${entry.kind === 'folder' ? 'is-folder' : ''}`}>{entry.kind === 'folder' ? <Folder size={17} /> : entry.contentState === 'protected' || entry.contentState === 'unsafe' ? <LockKeyhole size={16} /> : <FileText size={16} />}</span>
            {entry.nodeView && entry.nodeView!=='browse' ? protectedSections.includes(entry.nodeView) ? <Link className="local-file-name" to={serverHref+'/'+entry.nodeView} title={tr('Open dedicated section')}>{entry.name}</Link> : <span className="local-file-name" title={tr('Metadata only; file operations are not available here.')}>{entry.name}</span> : entry.kind === 'folder' ? <button type="button" className="local-file-name" disabled={!available} onClick={() => setPath(entry.path)}>{entry.name}</button> : entry.path === 'server.properties' && canViewSettings ? <Link className="local-file-name" to={`${serverHref}/properties`}>{entry.name}</Link> : entry.canRead ? <button type="button" className="local-file-name" title={entry.reason ? tr(entry.reason) : undefined} disabled={!available} onClick={() => void openTextFile(entry)}>{entry.name}</button> : <span className="local-file-name" title={entry.reason ?? undefined}>{entry.name}</span>}
            {entry.reason && entry.contentState !== 'editable' && <small className="local-file-state" title={translateText(entry.reason, currentLocale())}>{tr(entry.nodeView==='browse' ? 'Browse metadata' : entry.nodeView ? 'Metadata only' : entry.contentState === 'protected' ? 'Protected' : entry.contentState === 'unsafe' ? 'Unsafe' : entry.contentState === 'oversized' ? 'Too large for preview' : 'Read only')}</small>}
          </div><span className="local-file-size">{entry.kind === 'folder' ? 'Folder' : formatFileSize(entry.sizeBytes)}</span><span className="local-file-date">{entry.modifiedAt ? new Date(entry.modifiedAt).toLocaleString(currentLocale()) : 'Unavailable'}</span>
          <div className="local-file-row-actions">{canDownload && entry.canDownload && <Button className="local-file-icon-action" kind="quiet" icon={ArrowDownToLine} title={`${translateText('Download', currentLocale())} ${entry.name}`} aria-label={`${translateText('Download', currentLocale())} ${entry.name}`} disabled={!available || busy} onClick={() => void download(entry)} />}{canRename && entry.canRename && <><Button className="local-file-icon-action" kind="quiet" icon={PencilLine} title={`${translateText('Rename', currentLocale())} ${entry.name}`} aria-label={`${translateText('Rename', currentLocale())} ${entry.name}`} disabled={busy || runtimeStatus !== 'stopped'} onClick={() => beginRename(entry)} /><Button className="local-file-icon-action" kind="quiet" icon={MoveRight} title={`${translateText('Move', currentLocale())} ${entry.name}`} aria-label={`${translateText('Move', currentLocale())} ${entry.name}`} disabled={busy || runtimeStatus !== 'stopped'} onClick={() => beginMove(entry)} />{remoteNodeId && entry.kind === 'file' && <Button className="local-file-icon-action" kind="quiet" icon={Copy} title={`${tr('Copy file')} ${entry.name}`} aria-label={`${tr('Copy file')} ${entry.name}`} disabled={busy || runtimeStatus !== 'stopped'} onClick={() => beginMove(entry, 'copy')} />}</>}{canDelete && entry.canTrash && <Button className="local-file-icon-action" kind="quiet" icon={Trash2} title={`${tr(remoteNodeId ? 'Remove file' : 'Move to trash')} ${entry.name}`} aria-label={`${tr(remoteNodeId ? 'Remove file' : 'Move to trash')} ${entry.name}`} disabled={busy || runtimeStatus !== 'stopped'} onClick={() => void moveToTrash(entry)} />}</div>
        </div>)}
        {inventory.entries.length === 0 && <div className="local-files-empty"><Folder size={20} /><strong>This folder is empty</strong><span>Create a text file or folder, or upload a supported item.</span></div>}
        {inventory.truncated && <div className="local-files-limit">{tr('Only part of this directory can be shown within the safe listing limits.')}</div>}
      </div>}
      {trashOpen && <div className="local-files-trash"><div className="local-files-subheading"><div><strong>Recoverable trash</strong><span>Items remain on disk until restored. Permanent deletion is not available here.</span></div><Badge>{trash.length} items</Badge></div>{trash.length ? trash.map((item) => <div className="local-file-trash-row" key={item.id}><span className="local-file-icon"><Archive size={15} /></span><span><strong>{item.originalPath}</strong><small>{item.kind === 'folder' ? 'Folder' : formatFileSize(item.sizeBytes)} · {new Date(item.deletedAt).toLocaleString(currentLocale())}</small></span>{canManage && <Button className="local-row-icon-action" icon={RotateCcw} title={`${translateText('Restore', currentLocale())} ${item.originalPath}`} aria-label={`${translateText('Restore', currentLocale())} ${item.originalPath}`} disabled={busy || runtimeStatus !== 'stopped'} onClick={() => void restoreTrashItem(item)}>Restore</Button>}</div>) : <div className="local-files-empty compact">Trash is empty.</div>}</div>}
    </Card>

    {dialog && <div className="local-file-dialog-backdrop"><section className="local-file-dialog" role="dialog" aria-modal="true" aria-labelledby="server-file-dialog-title"><div className="local-file-dialog-heading"><span className="local-backup-icon">{dialog === 'folder' ? <FolderPlus size={16} /> : dialog === 'file' ? <FilePlus2 size={16} /> : (dialog === 'move' || dialog === 'copy') ? <MoveRight size={16} /> : <PencilLine size={16} />}</span><div><h3 id="server-file-dialog-title">{dialog === 'folder' ? 'Create folder' : dialog === 'file' ? 'Create text file' : dialog === 'rename' ? 'Rename item' : dialog === 'copy' ? 'Copy file' : 'Move item'}</h3><p>{dialog === 'rename' ? 'The item will stay in its current folder.' : (dialog === 'move' || dialog === 'copy') ? 'The original name will be kept.' : 'Paths are relative to the managed server folder.'}</p></div></div><form onSubmit={(event) => void ((dialog === 'move' || dialog === 'copy') ? moveItem(event) : dialog === 'rename' ? renameItem(event) : createItem(event))}><label className="field"><span className="field-label">{(dialog === 'move' || dialog === 'copy') ? 'Destination folder' : dialog === 'rename' ? 'New name' : 'Name'}</span><input autoFocus value={dialogName} onChange={(event) => setDialogName(event.target.value)} placeholder={(dialog === 'move' || dialog === 'copy') ? 'config' : dialog === 'rename' ? 'new-name.txt' : dialog === 'folder' ? 'config' : 'notes.txt'} /></label>{dialog === 'file' && <label className="field"><span className="field-label">Initial text</span><textarea rows={5} value={dialogText} onChange={(event) => setDialogText(event.target.value)} /></label>}{error && <div className="local-inline-error" role="alert">{error}</div>}<div className="local-file-dialog-actions"><Button type="button" disabled={busy} onClick={() => { setDialog(null); setDialogEntry(null); setError(null) }}>Cancel</Button><Button kind="primary" icon={(dialog === 'move' || dialog === 'copy') ? MoveRight : dialog === 'rename' ? PencilLine : dialog === 'folder' ? FolderPlus : FilePlus2} disabled={!available || busy || (dialog !== 'move' && dialog !== 'copy' && !dialogName.trim())} type="submit">{busy ? 'Working…' : (dialog === 'move' || dialog === 'copy') ? (dialog === 'copy' ? 'Copy file' : 'Move item') : dialog === 'rename' ? 'Rename item' : dialog === 'folder' ? 'Create folder' : 'Create file'}</Button></div></form></section></div>}

    {editor && <div className="local-file-dialog-backdrop"><section className="local-file-dialog local-file-editor" role="dialog" aria-modal="true" aria-labelledby="server-text-editor-title">
      <div className="local-file-dialog-heading"><span className="local-backup-icon"><FileText size={16} /></span><div>
        <h3 id="server-text-editor-title">{tr(editable ? 'Edit' : 'View')} <span data-no-translate>{editor.path}</span></h3>
        <p>{formatFileSize(editor.sizeBytes)}{editor.sha256 && <> · SHA-256 {editor.sha256.slice(0, 16)}…</>}</p>
      </div><Button kind="quiet" onClick={closeEditor}>{tr('Close')}</Button></div>
      {editorError && <div className="local-inline-error" role="alert">{editorError}
        {editorConflict && <><Button icon={RotateCcw} onClick={() => void reloadEditor()}>{tr('Reload file')}</Button><Button onClick={() => void copyEditor()}>{tr('Copy unsaved text')}</Button></>}
      </div>}
      {editor.text !== null ? <form onSubmit={(event) => void saveTextFile(event)}>
        <ChunkBoundary compact><FileCodeEditor key={editor.path} path={editor.path} value={editorText} readOnly={!editable || !available} onChange={setEditorText} />
        </ChunkBoundary>
        <div className="local-file-editor-footer"><span>{editable ? tr(changed ? 'Unsaved edits' : 'No unsaved edits') + ' · ' + tr(remoteNodeId ? 'Saves verify the last opened revision.' : 'Saves create a private recovery copy.') : tr('Read only access')}</span>
          {editable && <Button kind="primary" icon={Check} disabled={!available || !changed || editorBusy} type="submit">{tr(editorBusy ? 'Saving…' : 'Save text')}</Button>}
        </div>
      </form> : <div className="local-files-empty"><FileText size={19} /><strong>{tr(editor.contentState === 'oversized' ? 'Large text' : 'Binary file')}</strong>
        <span>{tr(editor.reason ?? 'Text preview is unavailable.')}</span>
        {inventory?.entries.some((entry) => entry.path === editor.path && entry.canDownload) && <Button icon={ArrowDownToLine} disabled={!available} onClick={() => void download({ path: editor.path, name: editor.path.split('/').at(-1) ?? editor.path, sizeBytes: editor.sizeBytes })}>{tr('Download')}</Button>}
      </div>}
      {editable && recoveries.length > 0 && <div className="local-file-recovery-list"><strong>{tr('Private recovery copies')}</strong>{recoveries.slice(0, 5).map((recovery) => <div key={recovery.id}>
        <span>{new Date(recovery.createdAt).toLocaleString(currentLocale())} · SHA-256 {recovery.sha256.slice(0, 10)}…</span>
        <Button kind="quiet" className="local-row-icon-action" icon={RotateCcw} title={tr('Restore')} aria-label={tr('Restore')} disabled={editorBusy || !editor.sha256} onClick={() => void restoreTextRecovery(recovery)}>{tr('Restore')}</Button>
      </div>)}</div>}
    </section></div>}
    {exportOpen && <div className="local-file-dialog-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setExportOpen(false)}><section className="local-file-dialog server-export-dialog" role="dialog" aria-modal="true" aria-labelledby="server-export-title" aria-describedby="server-export-warning"><div className="local-file-dialog-heading"><span className="local-backup-icon"><Archive size={16} /></span><div><h3 id="server-export-title">{tr('Prepare server archive')}</h3><p data-no-translate>{serverName}</p></div></div><p id="server-export-warning" className="server-export-warning">{tr('This archive can contain world data, player data and custom configuration. Review it before sharing.')}</p><p className="server-export-exclusions">{tr('Private files, dedicated settings, temporary files, mounted folders, links and special files are excluded.')}</p><div className="local-file-dialog-actions"><Button type="button" onClick={() => setExportOpen(false)}>{translateText('Cancel', currentLocale())}</Button><Button kind="primary" icon={ArrowDownToLine} onClick={() => { setExportOpen(false); window.location.assign(`/api/v1/admin/servers/${encodeURIComponent(serverId)}/export.zip`) }}>{tr('Download ZIP')}</Button></div></section></div>}
  </div>
}

function formatFileSize(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
