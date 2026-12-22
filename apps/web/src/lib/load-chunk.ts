import { lazy, type ElementType } from 'react'

/** Only import failures use this recovery UI. Never retry by reloading over an unsaved form. */
export class ChunkLoadError extends Error {
  constructor(cause: unknown) {
    super('Could not load an application module', { cause })
    this.name = 'ChunkLoadError'
  }
}

export async function loadChunk<T>(loader: () => Promise<T>): Promise<T> {
  try { return await loader() }
  catch (cause) { throw new ChunkLoadError(cause) }
}

export function lazyChunk<T extends Exclude<ElementType, string>>(loader: () => Promise<{ default: T }>) {
  return lazy(() => loadChunk(loader))
}
