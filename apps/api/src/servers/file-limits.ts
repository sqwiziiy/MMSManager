import { DEFAULT_FILE_LIMITS, fileLimitsSchema, type FileLimits } from '@mmsmanager/shared'
import { eq } from 'drizzle-orm'
import type { AppDatabase } from '../db/client.js'
import { auditEvents, fileLimitSettings, users } from '../db/schema.js'

export class FileLimitsError extends Error {
  readonly code = 'FILE_LIMITS_FORBIDDEN'
}

export class FileLimitsService {
  constructor(private readonly db: AppDatabase, private readonly now: () => number = Date.now) {}

  get(): FileLimits {
    const row = this.db.select().from(fileLimitSettings).where(eq(fileLimitSettings.id, 1)).get()
    if (!row) return { ...DEFAULT_FILE_LIMITS }
    return fileLimitsSchema.parse({ textBytes: row.textBytes, downloadBytes: row.downloadBytes, uploadBytes: row.uploadBytes, batchBytes: row.batchBytes })
  }

  update(actorUserId: string, input: FileLimits): FileLimits {
    const limits = fileLimitsSchema.parse(input)
    const at = new Date(this.now()).toISOString()
    this.db.transaction((tx) => {
      const actor = tx.select({ role: users.role, enabled: users.enabled }).from(users).where(eq(users.id, actorUserId)).get()
      if (actor?.role !== 'administrator' || !actor.enabled) throw new FileLimitsError('Administrator access is required.')
      tx.insert(fileLimitSettings).values({ id: 1, ...limits, updatedAt: at })
        .onConflictDoUpdate({ target: fileLimitSettings.id, set: { ...limits, updatedAt: at } }).run()
      tx.insert(auditEvents).values({ actorUserId, subjectUserId: null, action: 'file.limits.updated', outcome: 'success', occurredAt: at }).run()
    })
    return this.get()
  }
}
