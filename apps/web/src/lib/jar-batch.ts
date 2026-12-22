import type { TransferDetail } from '../api/remote-file-transfer'
import { MAX_SERVER_JAR_BATCH_FILES, MAX_SERVER_JAR_BYTES, serverJarFilenameSchema } from '@mmsmanager/shared'
import type { ServerJarUploadPreview, ServerModEntry } from '@mmsmanager/shared'

type LocalJar = Pick<File, 'name' | 'size'>
export type JarUploadItem<T extends LocalJar = File> = {
  file: T
  status: 'waiting' | 'checking' | 'uploading' | 'installed' | 'skipped' | 'error'
  decision: 'replace' | null
  preview: (ServerJarUploadPreview & { sha256?: string }) | null
  error: string | null
  progress: number
  transfer?: TransferDetail
}

export function prepareJarSelection<T extends LocalJar>(files: readonly T[]): { items: JarUploadItem<T>[]; error: string | null } {
  if (files.length > MAX_SERVER_JAR_BATCH_FILES) return { items: [], error: 'Choose no more than 12 JAR files in one batch.' }
  const names = new Map<string, number>()
  for (const file of files) names.set(file.name.toLowerCase(), (names.get(file.name.toLowerCase()) ?? 0) + 1)
  return { error: null, items: files.map((file) => {
    const error = !serverJarFilenameSchema.safeParse(file.name).success ? 'The name must not contain a path.'
      : file.size > MAX_SERVER_JAR_BYTES ? 'A mod or plugin JAR may not exceed 128 MiB.'
        : !file.size ? 'The uploaded JAR is empty.'
          : (names.get(file.name.toLowerCase()) ?? 0) > 1 ? 'The same filename was selected more than once.' : null
    return { file, status: error ? 'error' : 'waiting', decision: null, preview: null, error, progress: 0 }
  }) }
}

export function existingJarConflict<T extends LocalJar>(item: JarUploadItem<T>, inventory: readonly ServerModEntry[]) {
  if (item.preview) return item.preview.conflict
  return inventory.find((entry) => entry.state !== 'quarantined' && entry.fileName.toLowerCase() === item.file.name.toLowerCase()) ?? null
}

export function competingJarIds<T extends LocalJar>(item: JarUploadItem<T>, all: readonly JarUploadItem<T>[]) {
  const id = item.preview?.modId?.toLowerCase()
  if (!id) return []
  return all.filter((other) => other !== item && ['waiting', 'uploading', 'installed'].includes(other.status) && other.preview?.modId?.toLowerCase() === id)
    .map((other) => other.file.name)
}

export function canInstallReviewedJars<T extends LocalJar>(items: readonly JarUploadItem<T>[]): boolean {
  const pending = items.filter((item) => item.status === 'waiting')
  return pending.length > 0 && pending.every((item) => item.preview !== null && (!item.preview.conflict || item.decision === 'replace')
    && !item.preview.modIdConflicts.length && competingJarIds(item, items).length === 0)
}
