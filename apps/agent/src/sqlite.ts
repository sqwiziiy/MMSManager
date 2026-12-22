import { createRequire } from 'node:module'

// node:sqlite is prefix-only; Vite 5/Vitest 2 do not classify it as a builtin.
export const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
