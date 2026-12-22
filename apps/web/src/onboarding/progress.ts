/** Browser-local UX state only: never a source of permissions or server identity. */
export const tours = {
  welcome: 'Workspace orientation', wizard: 'Create a server', workspace: 'Server workspace',
  worlds: 'Worlds and backups', nodes: 'Nodes and agents', users: 'Users and permissions',
} as const
export type Tour = keyof typeof tours
export type RecordValue = { status: 'started' | 'skipped' | 'done'; step: number }
export type Progress = Partial<Record<Tour, RecordValue>>
export const maxSteps = 12
export const storageKey = (userId: string) => 'mmsmanager:guided-tours:v1:' + encodeURIComponent(userId)
export const adminOnly = (id: Tour) => id === 'users' || id === 'nodes' || id === 'wizard'

export function decodeProgress(value: string | null): Progress {
  if (!value || value.length > 3000) return {}
  try {
    const data = JSON.parse(value)
    if (data?.version !== 1 || !data.tours || typeof data.tours !== 'object') return {}
    const clean: Progress = {}
    for (const id of Object.keys(tours) as Tour[]) {
      const row = data.tours[id]
      if (row && ['started','skipped','done'].includes(row.status) &&
        Number.isSafeInteger(row.step) && row.step >= 0 && row.step < maxSteps) clean[id] = { status: row.status, step: row.step }
    }
    return clean
  } catch { return {} }
}
export function progressStore(key: string, storage: () => Pick<Storage,'getItem'|'setItem'>) {
  let memory: Progress = {}, volatile = false
  const read = () => {
    if (!volatile) try { memory = decodeProgress(storage().getItem(key)) } catch { volatile = true }
    return memory
  }
  return { read, write(tour?: Tour, value?: RecordValue) {
    const next = tour && value ? { ...read(), [tour]: value } : {}
    if (!volatile) try { storage().setItem(key,encodeProgress(next)) } catch { volatile = true }
    memory = next
    return next
  } }
}
export function encodeProgress(progress: Progress) { return JSON.stringify({ version: 1, tours: progress }) }
