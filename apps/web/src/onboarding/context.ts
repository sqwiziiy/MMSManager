import { createContext, useContext } from 'react'
import type { Progress, Tour } from './progress'
export type Run = { tour: Tour; step: number; path: string; restart: boolean }
export type Guide = {
  progress: Progress; active: Run | null; pending: Tour | null; landing: string; error: boolean; clearError: () => void; admin: boolean; wizardOpen: boolean
  start: (tour: Tour, trigger: HTMLElement | null, replay?: boolean) => void
  save: (tour: Tour, status: 'skipped' | 'done') => void
  advance: (step: number, path: string) => void
  pause: () => void
  reset: () => void
  replay: (tour: Tour, trigger: HTMLElement) => void
}
export const GuideContext = createContext<Guide | null>(null)
export function useGuide() { const guide = useContext(GuideContext); if (!guide) throw new Error('Missing tour provider'); return guide }
