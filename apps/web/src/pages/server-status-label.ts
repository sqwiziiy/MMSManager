export function statusLabel(status: string) {
  const labels: Record<string, string> = { stopped: 'Stopped', starting: 'Starting', running: 'Running', stopping: 'Stopping', crashed: 'Crashed', error: 'Error', 'external/unmanaged': 'Unmanaged', unavailable: 'Unavailable' }
  return labels[status] ?? 'Unavailable'
}
