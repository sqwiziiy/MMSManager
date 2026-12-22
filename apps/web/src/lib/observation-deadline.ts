/** A stalled observation must not indefinitely preserve 'online'. Never retry a mutation here. */
export function observationDeadline(signal: AbortSignal) {
  return AbortSignal.any([signal, AbortSignal.timeout(6000)])
}
