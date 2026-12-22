import { eq, sql } from 'drizzle-orm'
import type { AppDatabase } from '../db/client.js'
import { localServers } from '../db/schema.js'

export const LOCAL_PROVIDER_ID = 'local'

/** Archived registrations also own backups. Visibility and ACL are not binding lookups. */
export function providerBinding(db: AppDatabase, serverId: string): string | undefined {
  return db.select({ id: localServers.providerId }).from(localServers).where(eq(localServers.id, serverId)).get()?.id
}

/** Do not run any legacy local worker/recovery pass on a database from another provider generation. */
export function assertLocalBindings(db: AppDatabase): void {
  if (db.select({ id: localServers.id }).from(localServers).where(sql`${localServers.providerId} IS NOT ${LOCAL_PROVIDER_ID}`).limit(1).get()) {
    throw new Error('Unsupported server provider binding. Local workers were not started; this database requires a compatible provider.')
  }
}
