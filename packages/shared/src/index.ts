import { z } from 'zod'
import { processExitSummary } from './process-exit.js'
export * from './process-exit.js'
import { publicHealthSchema, userRoleSchema, landingPageSchema, userPreferencesSchema, userPreferencesUpdateSchema, authUserSchema, authMeSchema, adminUserSchema, auditRecordSchema } from './auth.js'
export * from './auth.js'

const nullablePercent = z.number().finite().min(0).max(100).nullable()
const nullableBytes = z.number().finite().nonnegative().nullable()
const datePattern = /^\d{4}-\d{2}-\d{2}$/

export const machineMetricSampleSchema = z.object({
  id: z.number().int().positive().nullable(),
  collectedAt: z.string().datetime({ offset: true }),
  cpuPercent: nullablePercent,
  coreCount: z.number().int().positive().nullable(),
  loadAverage: z.object({ one: z.number().finite(), five: z.number().finite(), fifteen: z.number().finite() }).nullable(),
  memory: z.object({
    usedBytes: nullableBytes,
    availableBytes: nullableBytes,
    totalBytes: nullableBytes,
    swapUsedBytes: nullableBytes,
    swapTotalBytes: nullableBytes,
    usedPercent: nullablePercent,
  }),
  storage: z.object({
    device: z.string().nullable(),
    mount: z.string().nullable(),
    usedBytes: nullableBytes,
    availableBytes: nullableBytes,
    totalBytes: nullableBytes,
    usedPercent: nullablePercent,
  }).nullable(),
  network: z.object({
    interface: z.string().nullable(),
    rxBytesPerSecond: nullableBytes,
    txBytesPerSecond: nullableBytes,
    rxTransferredBytes: nullableBytes,
    txTransferredBytes: nullableBytes,
  }),
  sampleStatus: z.enum(['ok', 'partial', 'error']),
  unavailableFields: z.array(z.string()),
  source: z.literal('systeminformation'),
})

export const machineHostSchema = z.object({
  id: z.literal('local'),
  hostname: z.string(),
  platform: z.string(),
  distro: z.string().nullable(),
  release: z.string().nullable(),
  architecture: z.string(),
  cpuModel: z.string().nullable(),
  coreCount: z.number().int().positive().nullable(),
  uptimeSeconds: z.number().finite().nonnegative().nullable(),
  source: z.literal('systeminformation'),
})

export const machineCurrentSchema = z.object({
  status: z.enum(['live', 'stale', 'collecting']),
  timeZone: z.string(),
  host: machineHostSchema.nullable(),
  sample: machineMetricSampleSchema.nullable(),
  lastSuccessfulAt: z.string().datetime({ offset: true }).nullable(),
  intervalMs: z.number().int().positive(),
  provenance: z.literal('LOCAL_HOST'),
})

export const machineStorageRoleSchema = z.enum(['system', 'home', 'application-data', 'server-data', 'local'])
export const machineStorageVolumeSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().min(1).max(64),
  roles: z.array(machineStorageRoleSchema).min(1).max(5),
  usedBytes: nullableBytes,
  availableBytes: nullableBytes,
  totalBytes: nullableBytes,
  usedPercent: nullablePercent,
  collectedAt: z.string().datetime({ offset: true }),
})
export const machineStoragePointSchema = z.object({
  collectedAt: z.string().datetime({ offset: true }),
  usedBytes: nullableBytes,
  availableBytes: nullableBytes,
  totalBytes: nullableBytes,
  usedPercent: nullablePercent,
})
export const machineStorageSeriesSchema = z.object({
  volumeId: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().min(1).max(64),
  roles: z.array(machineStorageRoleSchema).min(1).max(5),
  points: z.array(machineStoragePointSchema).max(500),
})
export const machineStorageSchema = z.object({
  volumes: z.array(machineStorageVolumeSchema).max(100),
  history: z.array(machineStorageSeriesSchema).max(100),
  historyRetentionDays: z.literal(30),
})

export const machineResourcePointSchema = z.object({
  observedAt: z.string().datetime({ offset: true }),
  sampleCount: z.number().int().positive(),
  cpuSampleCount: z.number().int().nonnegative().optional(),
  networkSampleCount: z.number().int().nonnegative().optional(),
  bucketSeconds: z.number().int().positive().optional(),
  coveragePercent: z.number().finite().min(0).max(100).optional(),
  cpuPercent: nullablePercent,
  memoryUsedBytes: nullableBytes,
  memoryTotalBytes: nullableBytes,
  memoryPercent: nullablePercent,
  storageUsedBytes: nullableBytes,
  storageTotalBytes: nullableBytes,
  storagePercent: nullablePercent,
  rxBytesPerSecond: nullableBytes,
  txBytesPerSecond: nullableBytes,
})

export const machineHistorySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  timeZone: z.string(),
  resolution: z.enum(['raw', 'minute']),
  bucketSeconds: z.number().int().positive(),
  coveragePercent: z.number().finite().min(0).max(100),
  points: z.array(machineResourcePointSchema),
})

export const monitoringSettingsSchema = z.object({
  fastSampleMs: z.number().int().min(1_000).max(60_000),
  historySaveMs: z.number().int().min(5_000).max(60_000),
  diskRefreshMs: z.number().int().min(10_000).max(60_000),
  statusPollMs: z.number().int().min(5_000).max(30_000),
}).strict()
export const monitoringSettingsUpdateSchema = monitoringSettingsSchema

export const backupSettingsSchema = z.object({
  maxArchiveBytes: z.number().int().min(1024 ** 2).max(256 * 1024 ** 3),
  storageQuotaBytes: z.number().int().min(1024 ** 2).max(1024 ** 4).nullable(),
  maxEntries: z.number().int().min(1).max(250_000),
  maxDurationMinutes: z.number().int().min(1).max(360),
}).strict()
export type BackupSettings = z.infer<typeof backupSettingsSchema>
export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  maxArchiveBytes: 20 * 1024 ** 3,
  storageQuotaBytes: 100 * 1024 ** 3,
  maxEntries: 100_000,
  maxDurationMinutes: 30,
}
export const backupSettingsResultSchema = backupSettingsSchema.extend({
  storageUsedBytes: z.number().int().nonnegative(),
  storageAvailableBytes: z.number().int().nonnegative().nullable(),
}).strict()
export const FILE_LIMIT_HARD_CAPS = {
  textBytes: 2 * 1024 ** 2, downloadBytes: 1024 ** 3,
  uploadBytes: 256 * 1024 ** 2, batchBytes: 1024 ** 3,
} as const
export const fileLimitsSchema = z.object({
  textBytes: z.number().int().min(1024).max(FILE_LIMIT_HARD_CAPS.textBytes),
  downloadBytes: z.number().int().min(1024).max(FILE_LIMIT_HARD_CAPS.downloadBytes),
  uploadBytes: z.number().int().min(1024).max(FILE_LIMIT_HARD_CAPS.uploadBytes),
  batchBytes: z.number().int().min(1024).max(FILE_LIMIT_HARD_CAPS.batchBytes),
}).strict().refine((value) => value.batchBytes >= value.uploadBytes, { message: 'The batch limit must be at least the per-file upload limit.' })
export type FileLimits = z.infer<typeof fileLimitsSchema>
export const DEFAULT_FILE_LIMITS: FileLimits = {
  textBytes: 512 * 1024, downloadBytes: 16 * 1024 ** 2,
  uploadBytes: 64 * 1024 ** 2, batchBytes: 256 * 1024 ** 2,
}
export const DEFAULT_MONITORING_SETTINGS: z.infer<typeof monitoringSettingsSchema> = {
  fastSampleMs: 1_000,
  historySaveMs: 10_000,
  diskRefreshMs: 30_000,
  statusPollMs: 15_000,
}

export const machineCalendarDaySchema = z.object({
  date: z.string().regex(datePattern),
  status: z.enum(['observed', 'partial', 'no-data', 'future']),
  sampleCount: z.number().int().nonnegative(),
  firstSampleAt: z.string().datetime({ offset: true }).nullable(),
  lastSampleAt: z.string().datetime({ offset: true }).nullable(),
  coveragePercent: z.number().finite().min(0).max(100),
})

export const machineCalendarSchema = z.object({
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
  timeZone: z.string(),
  days: z.array(machineCalendarDaySchema),
})

export const machineEventSchema = z.object({
  id: z.number().int().positive(),
  occurredAt: z.string().datetime({ offset: true }),
  category: z.enum(['collector', 'sample']),
  severity: z.enum(['info', 'warning', 'error']),
  message: z.string(),
  source: z.literal('local-backend'),
})

export const activityCategorySchema = z.enum(['all', 'system', 'security', 'server', 'player', 'backup', 'automation'])
export const activityQuerySchema = z.object({
  category: activityCategorySchema.default('all'),
  serverId: z.string().uuid().optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
}).strict().superRefine((value, context) => {
  if (value.from && value.to && Date.parse(value.from) > Date.parse(value.to)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'The end of the activity range must be after its start.' })
  }
})
export const activityItemSchema = z.object({
  id: z.string().min(1).max(120),
  occurredAt: z.string().datetime({ offset: true }),
  category: activityCategorySchema.exclude(['all']),
  title: z.string().min(1).max(120),
  description: z.string().max(300),
  outcome: z.enum(['success', 'failure', 'info']),
  source: z.enum(['machine', 'audit', 'server-action', 'server-log']),
  serverId: z.string().uuid().nullable(),
  serverName: z.string().max(60).nullable(),
  actor: z.string().max(60).nullable(),
  redacted: z.boolean(),
}).strict()
export const activityResponseSchema = z.object({
  events: z.array(activityItemSchema).max(100),
  nextCursor: z.string().max(512).nullable(),
  hasMore: z.boolean(),
}).strict()
export const notificationItemSchema = z.object({
  eventId: z.string().min(1).max(120),
  event: activityItemSchema,
  readAt: z.string().datetime({ offset: true }).nullable(),
}).strict()
export const notificationsResponseSchema = z.object({
  items: z.array(notificationItemSchema).max(100),
  unreadCount: z.number().int().nonnegative().max(100),
}).strict()
export const notificationEventIdParamSchema = z.object({ eventId: z.string().min(1).max(120).regex(/^(?:machine|audit|server-action|server-log|restart):[^/]+$/) }).strict()

export const machineDaySummarySchema = z.object({
  sampleCount: z.number().int().nonnegative(),
  firstSampleAt: z.string().datetime({ offset: true }).nullable(),
  lastSampleAt: z.string().datetime({ offset: true }).nullable(),
  coveragePercent: z.number().finite().min(0).max(100),
  cpuAveragePercent: nullablePercent,
  cpuMaximumPercent: nullablePercent,
  memoryPeakUsedBytes: nullableBytes,
  memoryTotalBytes: nullableBytes,
  memoryPeakPercent: nullablePercent,
  storageSnapshotUsedBytes: nullableBytes,
  storagePeakUsedBytes: nullableBytes,
  storageTotalBytes: nullableBytes,
  networkReceivedBytes: nullableBytes,
  networkTransmittedBytes: nullableBytes,
})

export const machineDaySchema = z.object({
  date: z.string().regex(datePattern),
  timeZone: z.string(),
  status: z.enum(['observed', 'partial', 'no-data', 'future']),
  summary: machineDaySummarySchema.nullable(),
  points: z.array(machineResourcePointSchema),
  events: z.array(machineEventSchema),
  window: z.object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    durationMs: z.number().int().positive(),
  }),
})

export const serverSoftwareSchema = z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge', 'unknown'])
export const serverEulaSchema = z.enum(['accepted', 'not-accepted', 'unknown'])
export const serverPortStatusSchema = z.enum(['valid', 'missing', 'invalid', 'unreadable'])
export const serverPortErrorCodeSchema = z.enum(['PORT_FILE_MISSING', 'PORT_FILE_UNREADABLE', 'PORT_PROPERTY_MISSING', 'PORT_VALUE_INVALID']).nullable()
// A provider capability describes a transport, not a grant to the signed-in user.
export const providerCapabilitySchema = z.enum([
  'runtime', 'lifecycle', 'consoleRead', 'consoleWrite', 'status', 'players', 'playerActions',
  'runtimeSettings', 'files', 'mods', 'properties', 'worlds', 'worldRename', 'worldTrash',
  'backups', 'automation', 'software', 'nativeLoader', 'registrations', 'nodeOverview',
])
export type ProviderCapability = z.infer<typeof providerCapabilitySchema>
export const serverProviderIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
export const serverProviderResultSchema = z.object({
  provider: z.object({ id: serverProviderIdSchema, capabilities: z.array(providerCapabilitySchema) }).strict(),
}).strict()
export const registeredServerSchema = z.object({
  providerId: serverProviderIdSchema.default('local'),
  id: z.string().uuid(),
  name: z.string(),
  directory: z.string(),
  source: z.enum(['created', 'imported']),
  software: serverSoftwareSchema,
  version: z.string().nullable(),
  jarName: z.string().nullable(),
  javaPath: z.string().nullable(),
  javaMajor: z.number().int().positive().nullable(),
  minMemoryMb: z.number().int().positive(),
  maxMemoryMb: z.number().int().positive(),
  port: z.number().int().min(1).max(65535).nullable(),
  portStatus: serverPortStatusSchema,
  portErrorCode: serverPortErrorCodeSchema,
  eula: serverEulaSchema,
  managed: z.boolean(),
  worldFolders: z.array(z.string()),
  createdAt: z.string().datetime({ offset: true }),
})
export const serverInventorySchema = z.object({
  servers: z.array(registeredServerSchema),
  managedRoot: z.string(),
  importRoots: z.array(z.string()),
})
export const unregisteredServerSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  version: z.string().nullable(),
  removedAt: z.string().datetime({ offset: true }),
  folderAvailable: z.boolean(),
  restoreBlockedReason: z.enum(['folder-missing', 'folder-conflict', 'folder-unsafe', 'registration-discarded']).nullable(),
}).strict()
export const unregisteredServerListSchema = z.object({ servers: z.array(unregisteredServerSchema).max(100) }).strict()
export const serverRegistrationRestoreResultSchema = z.object({ ok: z.literal(true), serverId: z.string().uuid() }).strict()
export const serverRegistrationDiscardRequestSchema = z.object({ confirmation: z.string().trim().min(1).max(60) }).strict()
export const serverRegistrationDiscardResultSchema = z.object({ ok: z.literal(true), serverId: z.string().uuid(), registrationDiscardedAt: z.string().datetime({ offset: true }) }).strict()
// IDs are still checked against the selected provider before any download.
export const minecraftVersionIdSchema = z.string().regex(/^[0-9][0-9A-Za-z._+-]{0,63}$/)
  .refine((value) => !value.includes('..') && !value.endsWith('.'), 'Invalid Minecraft version identifier.')
const loaderIdSchema = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/)
  .refine((value) => !value.includes('..') && !value.endsWith('.'), 'Invalid loader identifier.')
export const serverSoftwareChangeRequestSchema = z.object({
  software: z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge']),
  version: minecraftVersionIdSchema,
  loaderVersion: loaderIdSchema.optional(),
  installerVersion: loaderIdSchema.optional(),
  paperBuild: z.number().int().positive().optional(),
  confirmation: z.string().trim().min(1).max(60),
  compatibilityAcknowledged: z.literal(true),
  experimentalAcknowledged: z.boolean().optional(),
}).strict().refine((value) => value.software !== 'fabric' || Boolean(value.loaderVersion && value.installerVersion), {
  path: ['loaderVersion'], message: 'Choose Fabric loader and installer versions.',
}).refine((value) => !['forge', 'neoforge'].includes(value.software) || Boolean(value.loaderVersion), {
  path: ['loaderVersion'], message: 'Choose an official Forge or NeoForge loader version.',
}).refine((value) => value.software !== 'paper' || Boolean(value.paperBuild), {
  path: ['paperBuild'], message: 'Choose an official stable Paper build.',
})
export const serverSoftwareDetectionSchema = z.object({
  serverId: z.string().uuid(), registeredSoftware: serverSoftwareSchema, registeredVersion: z.string().nullable(),
  detectedSoftware: serverSoftwareSchema.nullable(), detectedVersion: z.string().nullable(), loaderVersion: z.string().nullable(),
  launchStrategy: z.enum(['jar', 'argfile']).nullable(), jarName: z.string().nullable(), registrationMatches: z.boolean(), rollbackAvailable: z.boolean(),
}).strict()
export const serverSoftwareDetectionResultSchema = z.object({ detection: serverSoftwareDetectionSchema }).strict()
export const serverSoftwareCorrectionRequestSchema = z.object({
  software: z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge']),
  version: minecraftVersionIdSchema,
  loaderVersion: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/).nullable(),
  confirmation: z.string().trim().min(1).max(60),
}).strict()
export const serverSoftwareCorrectionResultSchema = z.object({ serverId: z.string().uuid(), software: z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge']), version: z.string() }).strict()
export const serverSoftwareChangeResultSchema = z.object({
  serverId: z.string().uuid(), software: z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge']), version: z.string(),
  backupId: z.string().uuid(), operationId: z.string().uuid(),
}).strict()
export const serverSoftwareRollbackResultSchema = z.object({ serverId: z.string().uuid(), rolledBackTo: z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge', 'unknown']), version: z.string().nullable() }).strict()
export const localServerSummarySchema = z.object({
  providerId: serverProviderIdSchema.default('local'),
  id: z.string().uuid(),
  name: z.string(),
  source: z.enum(['created', 'imported']),
  software: serverSoftwareSchema,
  version: z.string().nullable(),
  jarName: z.string().nullable(),
  javaMajor: z.number().int().positive().nullable(),
  minMemoryMb: z.number().int().positive(),
  maxMemoryMb: z.number().int().positive(),
  port: z.number().int().min(1).max(65535).nullable(),
  portStatus: serverPortStatusSchema,
  portErrorCode: serverPortErrorCodeSchema,
  eula: serverEulaSchema,
  managed: z.boolean(),
  worldFolders: z.array(z.string()),
  createdAt: z.string().datetime({ offset: true }),
  runtimeStatus: z.enum(['stopped', 'starting', 'running', 'stopping', 'crashed', 'error', 'external/unmanaged']).optional(),
})
export const localServerListSchema = z.object({ servers: z.array(localServerSummarySchema) })
export const serverImportResultSchema = z.object({ server: localServerSummarySchema })
export const serverMetadataUpdateSchema = z.object({ name: z.string().trim().min(1).max(60) }).strict()
export const serverAccessPermissionsSchema = z.object({
  viewServer: z.boolean(),
  viewLogs: z.boolean(),
  sendConsoleCommands: z.boolean(),
  controlLifecycle: z.boolean(),
  startServer: z.boolean(),
  stopServer: z.boolean(),
  restartServer: z.boolean(),
  viewPlayers: z.boolean(),
  moderatePlayers: z.boolean(),
  viewMods: z.boolean(),
  manageMods: z.boolean(),
  viewFiles: z.boolean(),
  manageFiles: z.boolean(),
  viewSettings: z.boolean(),
  manageSettings: z.boolean(),
  viewWorlds: z.boolean(),
  viewBackups: z.boolean(),
  createBackups: z.boolean(),
}).strict().superRefine((permissions, context) => {
  const requiresServerView = Object.entries(permissions).some(([key, value]) => key !== 'viewServer' && value)
  if (requiresServerView && !permissions.viewServer) context.addIssue({ code: 'custom', path: ['viewServer'], message: 'Server visibility is required for scoped permissions.' })
  for (const [managed, viewed] of [['manageMods', 'viewMods'], ['moderatePlayers', 'viewPlayers'], ['manageFiles', 'viewFiles'], ['manageSettings', 'viewSettings'], ['createBackups', 'viewBackups']] as const) {
    if (permissions[managed] && !permissions[viewed]) context.addIssue({ code: 'custom', path: [viewed], message: 'View access is required for this management permission.' })
  }
})
export const serverAccessGrantUserSchema = z.object({
  userId: z.string().uuid(), username: z.string(), displayName: z.string(), role: userRoleSchema,
  enabled: z.boolean(), permissions: serverAccessPermissionsSchema,
}).strict()
export const serverAccessAdminResultSchema = z.object({ users: z.array(serverAccessGrantUserSchema).max(500) }).strict()
export const serverAccessUpdateSchema = z.object({ userId: z.string().uuid(), permissions: serverAccessPermissionsSchema }).strict()
  .superRefine(({ permissions }, context) => {
    if (permissions.manageFiles || permissions.manageMods) context.addIssue({ code: 'custom', path: ['permissions'], message: 'File and mod changes require an Administrator.' })
    if (permissions.sendConsoleCommands) context.addIssue({ code: 'custom', path: ['permissions', 'sendConsoleCommands'], message: 'Unrestricted console commands are Administrator-only.' })
    if (permissions.controlLifecycle) context.addIssue({ code: 'custom', path: ['permissions', 'controlLifecycle'], message: 'Use the individual lifecycle grants.' })
  })
export const serverAccessSelfResultSchema = z.object({
  administrator: z.boolean(), permissions: serverAccessPermissionsSchema,
}).strict()
export const fileAccessOperationSchema = z.enum(['list', 'read', 'download', 'edit', 'create', 'upload', 'move', 'rename', 'trash', 'restore'])
export const memberFileOperationSchema = z.enum(['list', 'read', 'download'])
export const fileAccessRuleSchema = z.object({
  operation: memberFileOperationSchema, path: z.string().max(2048), scope: z.enum(['file', 'subtree']), effect: z.enum(['allow', 'deny']),
}).strict()
export const serverFileAccessUpdateSchema = z.object({
  revision: z.number().int().nonnegative(), operations: z.array(memberFileOperationSchema).max(3), rules: z.array(fileAccessRuleSchema).max(100),
}).strict()
export const serverFileAccessSchema = serverFileAccessUpdateSchema.extend({
  revoked: z.object({ files: z.boolean(), mods: z.boolean() }).strict(),
  effective: z.array(z.object({
    operation: fileAccessOperationSchema, allowed: z.boolean(), source: z.enum(['explicit', 'inherited', 'none', 'protected']),
    matchedPath: z.string().max(2048).nullable(), reason: z.string().max(180).nullable(),
  }).strict()).length(10),
}).strict()
export const serverFileAccessQuerySchema = z.object({ path: z.string().max(2048).default('') }).strict()
export const serverFileAccessUserParamsSchema = z.object({ serverId: z.string().uuid(), userId: z.string().uuid() }).strict()
export const serverImportRequestSchema = z.object({
  path: z.string().trim().min(1).max(1024),
}).strict()
export const serverImportRegistrationSchema = serverImportRequestSchema.extend({
  name: z.string().trim().min(1).max(60),
  minMemoryMb: z.number().int().min(512).max(131072),
  maxMemoryMb: z.number().int().min(512).max(131072),
}).strict().refine((value) => value.maxMemoryMb >= value.minMemoryMb, {
  path: ['maxMemoryMb'], message: 'Maximum memory must be at least the minimum memory.',
})
export const serverImportPreviewSchema = z.object({
  path: z.string(),
  directoryName: z.string(),
  software: serverSoftwareSchema,
  version: z.string().nullable(),
  jarName: z.string().nullable(),
  port: z.number().int().min(1).max(65535).nullable(),
  eula: serverEulaSchema,
  worldFolders: z.array(z.string()),
  alreadyRegistered: z.boolean(),
})

export const serverTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  software: z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge']),
  version: minecraftVersionIdSchema,
  minMemoryMb: z.number().int().min(512).max(131072),
  maxMemoryMb: z.number().int().min(512).max(131072),
}).strict().refine((value) => value.maxMemoryMb >= value.minMemoryMb, {
  path: ['maxMemoryMb'], message: 'Maximum memory must be at least the minimum memory.',
})
export const serverTemplateIdParamSchema = z.object({ templateId: z.string().uuid() }).strict()
export const serverTemplateSchema = serverTemplateInputSchema.extend({
  id: z.string().uuid(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
}).strict()
export const serverTemplateListSchema = z.object({ templates: z.array(serverTemplateSchema).max(200) }).strict()
export const serverTemplateResultSchema = z.object({ template: serverTemplateSchema }).strict()

export const installSoftwareSchema = z.enum(['vanilla', 'fabric', 'paper', 'forge', 'neoforge'])
export const installCatalogQuerySchema = z.object({
  software: installSoftwareSchema,
  version: minecraftVersionIdSchema.optional(),
  loaderVersion: loaderIdSchema.optional(),
  installerVersion: loaderIdSchema.optional(),
}).strict().refine((value) => !value.loaderVersion || Boolean(value.version && (['forge', 'neoforge'].includes(value.software) || (value.software === 'fabric' && value.installerVersion))), {
  path: ['loaderVersion'], message: 'Loader verification requires a supported software version.',
}).refine((value) => !value.installerVersion || Boolean(value.software === 'fabric' && value.version && value.loaderVersion), {
  path: ['installerVersion'], message: 'Installer verification requires a Fabric version and loader.',
})
export const installCatalogSchema = z.object({
  software: installSoftwareSchema,
  versions: z.array(z.string()).max(1000),
  loaders: z.array(z.string()).max(5000),
  experimentalLoaders: z.array(z.string()).max(5000),
  builds: z.array(z.number().int().positive()).max(5000),
  installerVersion: z.string().nullable(),
  requiredJavaMajor: z.number().int().positive().nullable(),
  versionChannels: z.record(z.string(), z.enum(['release', 'snapshot', 'prerelease', 'rc'])).optional(),
  loaderJavaMajors: z.record(z.string(), z.number().int().positive()).optional(),
  loaderLabels: z.record(z.string(), z.object({ recommended: z.boolean(), latest: z.boolean() }).strict()).optional(),
  installerVersions: z.array(loaderIdSchema).max(5000).optional(),
  experimentalInstallers: z.array(loaderIdSchema).max(5000).optional(),
  verifiedLoader: loaderIdSchema.optional(),
  verifiedInstaller: loaderIdSchema.optional(),
  paperChannels: z.array(z.string().max(40)).max(32).optional(),
  unavailableReason: z.enum(['version-unavailable', 'java-unknown', 'no-stable-build', 'no-loader', 'no-installer']).nullable().optional(),
}).strict()
export const serverInstallRequestSchema = z.object({
  name: z.string().trim().min(1).max(60),
  directoryName: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._ -]*$/).refine((value) => value !== '.' && value !== '..'),
  software: installSoftwareSchema,
  version: minecraftVersionIdSchema,
  loaderVersion: loaderIdSchema.optional(),
  installerVersion: loaderIdSchema.optional(),
  paperBuild: z.number().int().positive().optional(),
  javaPath: z.string().trim().min(1).max(1024),
  minMemoryMb: z.number().int().min(512).max(131072),
  maxMemoryMb: z.number().int().min(512).max(131072),
  port: z.number().int().min(1).max(65535),
  eulaAccepted: z.boolean(),
  experimentalAcknowledged: z.boolean().optional(),
}).strict().refine((value) => value.maxMemoryMb >= value.minMemoryMb, {
  path: ['maxMemoryMb'], message: 'Maximum memory must be at least the minimum memory.',
}).refine((value) => value.software !== 'fabric' || Boolean(value.loaderVersion && value.installerVersion), {
  path: ['loaderVersion'], message: 'Choose Fabric loader and installer versions.',
}).refine((value) => !['forge', 'neoforge'].includes(value.software) || Boolean(value.loaderVersion), {
  path: ['loaderVersion'], message: 'Choose an official Forge or NeoForge loader version.',
}).refine((value) => value.software !== 'paper' || Boolean(value.paperBuild), {
  path: ['paperBuild'], message: 'Choose an official stable Paper build.',
})
export const installOperationSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  directoryName: z.string(),
  software: installSoftwareSchema,
  version: z.string(),
  loaderVersion: z.string().max(100).nullable(),
  status: z.enum(['pending', 'downloading', 'validating', 'completed', 'failed']),
  progress: z.number().int().min(0).max(100),
  phase: z.string(),
  installerLog: z.string().max(24_000),
  serverId: z.string().uuid().nullable(),
  artifactUrl: z.string().url().nullable(),
  artifactSize: z.number().int().positive().nullable(),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  checksumType: z.enum(['sha1', 'sha256']).nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  partialDirectory: z.string().nullable(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
}).strict()
export const installOperationResultSchema = z.object({ operation: installOperationSchema }).strict()
export const installOperationListSchema = z.object({ operations: z.array(installOperationSchema) }).strict()
export const installOperationIdSchema = z.object({ operationId: z.string().uuid() }).strict()
export const localServerIdSchema = z.object({ serverId: z.string().uuid() }).strict()
export const nativeLoaderCorrectionPreviewSchema = z.object({
  serverId: z.string().uuid(),
  name: z.string(),
  currentSoftware: serverSoftwareSchema,
  software: z.enum(['forge', 'neoforge']),
  version: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){1,3}$/),
  loaderVersion: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,99}$/),
  launchStrategy: z.enum(['jar', 'argfile']),
  jarName: z.string().nullable(),
  argsFile: z.string().nullable(),
}).strict()
export const nativeLoaderCorrectionPreviewResultSchema = z.object({ detection: nativeLoaderCorrectionPreviewSchema }).strict()
export const nativeLoaderCorrectionRequestSchema = z.object({
  software: z.enum(['forge', 'neoforge']),
  version: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){1,3}$/),
  loaderVersion: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,99}$/),
}).strict()
export const nativeLoaderCorrectionResultSchema = z.object({ serverId: z.string().uuid(), software: z.enum(['forge', 'neoforge']), version: z.string() }).strict()
export const serverRuntimeStatusSchema = z.enum(['stopped', 'starting', 'running', 'stopping', 'crashed', 'error', 'external/unmanaged', 'unavailable'])
export const serverRuntimeSchema = z.object({
  serverId: z.string().uuid(),
  status: serverRuntimeStatusSchema,
  startedAt: z.string().datetime({ offset: true }).nullable(),
  uptimeSeconds: z.number().finite().nonnegative().nullable(),
  memoryRssBytes: z.number().int().nonnegative().nullable(),
  cpuPercent: z.number().finite().min(0).max(100).nullable(),
  ready: z.boolean(),
  playersOnline: z.null(),
  eula: serverEulaSchema,
  configuredPort: z.number().int().min(1).max(65535).nullable(),
  processPort: z.number().int().min(1).max(65535).nullable(),
  portStatus: serverPortStatusSchema,
  portErrorCode: serverPortErrorCodeSchema,
  restartRequired: z.boolean(),
  lastExitCode: z.number().int().nullable(),
  lastExit: processExitSummary.optional(),
  lastExitStatus: z.enum(['none', 'code', 'unavailable']).optional(),
  maintenancePending: z.literal(true).optional(),
  cpuSampleState: z.enum(['inactive', 'warming', 'ready', 'unavailable']).optional(),
  errorMessage: z.string().nullable(),
}).strict()
export const serverRuntimeResultSchema = z.object({ runtime: serverRuntimeSchema }).strict()
export const jvmOptionsSchema = z.object({
  collector: z.enum(['default', 'g1', 'zgc']),
  maxGCPauseMs: z.number().int().min(50).max(1000).nullable(),
  parallelGcThreads: z.number().int().min(1).max(64).nullable(),
  alwaysPreTouch: z.boolean(),
  disableExplicitGc: z.boolean(),
}).strict().superRefine((value, context) => {
  if (value.collector === 'default' && (value.maxGCPauseMs !== null || value.parallelGcThreads !== null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['collector'], message: 'Choose a collector before setting collector-specific values.' })
  }
})
export const serverRuntimeSettingsSchema = z.object({
  serverId: z.string().uuid(),
  javaPath: z.string().nullable(),
  javaMajor: z.number().int().positive().nullable(),
  javaSelectionMode: z.enum(['auto', 'manual']),
  javaSelectionReason: z.enum(['manual-selection', 'automatic-exact-minimum', 'automatic-lowest-meeting-minimum', 'automatic-requirement-unknown', 'automatic-no-runtime', 'automatic-scan-unavailable']),
  javaCompatibilityOverrideConfirmed: z.boolean(),
  requiredJavaMajor: z.number().int().positive().nullable(),
  minMemoryMb: z.number().int().min(512).max(131072),
  maxMemoryMb: z.number().int().min(512).max(131072),
  jvmOptions: jvmOptionsSchema,
  compatibility: z.enum(['meets-minimum', 'unknown', 'below-minimum']),
  runtimeStatus: serverRuntimeStatusSchema,
  restartRequired: z.boolean(),
  startScript: z.enum(['synchronized', 'customized', 'missing', 'untracked']),
}).strict()
export const serverRuntimeSettingsResultSchema = z.object({ settings: serverRuntimeSettingsSchema }).strict()
export const serverRuntimeSettingsUpdateSchema = z.object({
  javaSelectionMode: z.enum(['auto', 'manual']).default('manual'),
  javaPath: z.string().trim().min(1).max(1024).nullable().default(null),
  confirmCompatibilityOverride: z.boolean().default(false),
  minMemoryMb: z.number().int().min(512).max(131072),
  maxMemoryMb: z.number().int().min(512).max(131072),
  jvmOptions: jvmOptionsSchema,
}).strict().refine((value) => value.maxMemoryMb >= value.minMemoryMb, {
  path: ['maxMemoryMb'], message: 'Maximum memory must be at least the minimum memory.',
})
export const serverStatusSchema = z.object({
  serverId: z.string().uuid(),
  checkedAt: z.string().datetime({ offset: true }),
  source: z.literal('local-status-ping'),
  state: z.enum(['reachable', 'unreachable', 'unavailable']),
  configuredPort: z.number().int().min(1).max(65535).nullable(),
  processPort: z.number().int().min(1).max(65535).nullable(),
  portStatus: serverPortStatusSchema,
  portErrorCode: serverPortErrorCodeSchema,
  restartRequired: z.boolean(),
  playersOnline: z.number().int().nonnegative().nullable(),
  playersMax: z.number().int().nonnegative().nullable(),
  versionName: z.string().max(120).nullable(),
  description: z.string().max(256).nullable(),
  latencyMs: z.number().int().nonnegative().nullable(),
  errorCode: z.string().nullable(),
  authoritativePlayerList: z.literal(false),
}).strict()
export const serverStatusResultSchema = z.object({ status: serverStatusSchema }).strict()
export const dashboardPlayerSummarySchema = z.object({
  playersOnline: z.number().int().nonnegative().nullable(),
  complete: z.boolean(),
  registeredServerCount: z.number().int().nonnegative(),
  pollIntervalMs: z.number().int().min(5_000).max(30_000),
  checkedAt: z.string().datetime({ offset: true }),
}).strict()
export const dashboardPlayerSummaryResultSchema = z.object({ summary: dashboardPlayerSummarySchema }).strict()
export const serverPlayerListSchema = z.object({
  serverId: z.string().uuid(),
  state: z.enum(['authoritative', 'unavailable']),
  source: z.enum(['owned-console-list', 'unavailable']),
  sampledAt: z.string().datetime({ offset: true }).nullable(),
  names: z.array(z.string().regex(/^[A-Za-z0-9_]{3,16}$/)).max(500),
  reason: z.string().max(160).nullable(),
}).strict()
export const serverPlayerListResultSchema = z.object({ players: serverPlayerListSchema }).strict()
export const serverPlayerActionSchema = z.enum(['kick', 'ban', 'pardon', 'op', 'deop', 'whitelist-add', 'whitelist-remove', 'whitelist-list'])
export const serverPlayerActionRequestSchema = z.object({
  action: serverPlayerActionSchema,
  username: z.string().trim().regex(/^[A-Za-z0-9_]{3,16}$/).optional(),
}).strict().refine((value) => value.action === 'whitelist-list' ? value.username === undefined : value.username !== undefined, {
  path: ['username'], message: 'A valid player name is required for this action.',
})
export const serverPlayerActionResultSchema = z.object({
  state: z.enum(['confirmed', 'unverified']),
  action: serverPlayerActionSchema,
  username: z.string().regex(/^[A-Za-z0-9_]{3,16}$/).nullable(),
  submittedAt: z.string().datetime({ offset: true }),
  confirmedAt: z.string().datetime({ offset: true }).nullable(),
}).strict()
export const serverModEntrySchema = z.object({
  id: z.string().min(1).max(180),
  fileName: z.string().min(1).max(180),
  sizeBytes: z.number().int().nonnegative(),
  state: z.enum(['enabled', 'disabled', 'quarantined']),
  metadataKind: z.enum(['fabric', 'paper', 'forge', 'neoforge', 'unknown']),
  metadataState: z.enum(['known', 'unknown']),
  modId: z.string().max(128).nullable(),
  name: z.string().max(160).nullable(),
  artifactVersion: z.string().max(120).nullable(),
  minecraftConstraint: z.string().max(120).nullable(),
  loaderConstraint: z.string().max(120).nullable(),
  dependencies: z.array(z.string().max(128)).max(64).nullable(),
}).strict()
export const serverModsInventorySchema = z.object({
  serverId: z.string().uuid(),
  supported: z.boolean(),
  loader: z.enum(['fabric', 'paper', 'forge', 'neoforge', 'unsupported']),
  loadDirectory: z.string().max(16).nullable(),
  items: z.array(serverModEntrySchema).max(300),
  truncated: z.boolean(),
  restartRequired: z.boolean(),
  runtimeStatus: z.enum(['stopped', 'starting', 'running', 'stopping', 'crashed', 'error', 'external/unmanaged', 'unavailable']),
}).strict()
export const serverModsInventoryResultSchema = z.object({ mods: serverModsInventorySchema }).strict()
export const MAX_SERVER_JAR_BYTES = 128 * 1024 * 1024
export const MAX_SERVER_JAR_BATCH_FILES = 12
export const serverJarFilenameSchema = z.string().min(5).max(180)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._ +\-]*\.jar$/i)
  .refine((value) => !/[. ]$/.test(value.slice(0, -4)))
const jarUploadConflictSchema = z.object({
  fileName: serverJarFilenameSchema,
  state: z.enum(['enabled', 'disabled']),
}).strict()
export const serverJarUploadPreviewSchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/),
  modId: z.string().max(128).nullable(),
  conflict: jarUploadConflictSchema.nullable(),
  modIdConflicts: z.array(jarUploadConflictSchema).max(500),
}).strict()
export const serverJarUploadInstallQuerySchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['add', 'replace']),
}).strict()
export const serverJarUploadResultSchema = z.object({
  installed: z.literal(true),
  restartRequired: z.boolean(),
}).strict()
export type ServerJarUploadPreview = z.infer<typeof serverJarUploadPreviewSchema>
export type ServerJarUploadInstallQuery = z.infer<typeof serverJarUploadInstallQuerySchema>
export const serverModMutationResultSchema = z.object({ ok: z.literal(true), restartRequired: z.boolean() }).strict()
export const serverConsoleEntrySchema = z.object({
  id: z.number().int().positive(),
  occurredAt: z.string().datetime({ offset: true }),
  source: z.enum(['stdout', 'stderr', 'system', 'command']),
  severity: z.enum(['info', 'warn', 'error', 'debug','unknown']),
  receivedAt:z.string().datetime({offset:true}).optional(),
  eventClock:z.string().regex(/^\d{2}:\d{2}:\d{2}(?:[.,]\d{3})?$/).nullable().optional(),
  message: z.string().max(8192),
}).strict()
export const serverConsoleSessionIdSchema = z.union([z.string().uuid(), z.literal('legacy')])
export const serverConsoleSessionSchema = z.object({
  id: serverConsoleSessionIdSchema,
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }).nullable(),
  outcome: z.enum(['running', 'stopped', 'crashed', 'interrupted', 'legacy']),
  entryCount: z.number().int().nonnegative(),
  oldestEntryId: z.number().int().positive().nullable(),
  latestEntryId: z.number().int().positive().nullable(),
  live: z.boolean(),
}).strict()
export const serverConsoleSessionsResponseSchema = z.object({ sessions: z.array(serverConsoleSessionSchema).max(101) }).strict()
export const serverConsoleResponseSchema = z.object({
  scannedThrough:z.number().int().safe().nonnegative().optional(),
  sessionId: serverConsoleSessionIdSchema.nullable(),
  entries: z.array(serverConsoleEntrySchema),
  nextAfter: z.number().int().positive().nullable(),
  olderThan: z.number().int().positive().nullable(),
}).strict()
export const serverConsoleQuerySchema = z.object({
  sessionId: serverConsoleSessionIdSchema.optional(),
  after: z.coerce.number().int().nonnegative().optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
}).strict().refine((query) => query.after === undefined || query.before === undefined, 'Choose either an older or newer console cursor.')
export const serverCommandSchema = z.object({ command: z.string().min(1).max(256).refine((value) => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value)) }).strict()
export const serverPropertyViewDistanceWriteSchema = z.number().int().min(3).max(32)

export const serverPropertySettingsSchema = z.object({
  onlineMode: z.boolean(),
  motd: z.string().max(120).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'MOTD cannot contain control characters.'),
  gameMode: z.enum(['survival', 'creative', 'adventure', 'spectator']),
  difficulty: z.enum(['peaceful', 'easy', 'normal', 'hard']),
  maxPlayers: z.number().int().min(1).max(500),
  // Preserve a legacy value on reads without treating it as a new, supported setting.
  viewDistance: z.union([z.literal(2), serverPropertyViewDistanceWriteSchema]),
  simulationDistance: z.number().int().min(3).max(32),
  spawnProtection: z.number().int().min(0).max(128),
  pvp: z.boolean(),
  whiteList: z.boolean(),
  allowNether: z.boolean(),
}).strict()
const serverPropertyEditableSettingsSchema = serverPropertySettingsSchema.extend({ viewDistance: serverPropertyViewDistanceWriteSchema })
export const serverPropertiesUpdateSchema = serverPropertyEditableSettingsSchema.partial().strict().refine((value) => Object.keys(value).length > 0, 'At least one property change is required.')
export const serverPropertiesUpdateRequestSchema = serverPropertyEditableSettingsSchema.partial().extend({
  advancedProperties: z.record(z.string().min(1).max(80), z.string().max(8192)).optional(),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
  confirmOnlineModeChange: z.boolean().optional(),
  confirmLevelNameChange: z.boolean().optional(),
  confirmWorldGenerationChange: z.boolean().optional(),
  confirmResourcePackChange: z.boolean().optional(),
  confirmGamePortChange: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).some((key) => !['advancedProperties', 'expectedSha256', 'confirmOnlineModeChange', 'confirmLevelNameChange', 'confirmWorldGenerationChange', 'confirmResourcePackChange', 'confirmGamePortChange'].includes(key)) || Object.keys(value.advancedProperties ?? {}).length > 0, 'At least one property change is required.')
export const serverPropertiesBackupSchema = z.object({ id: z.string().uuid(), createdAt: z.string().datetime({ offset: true }), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export const serverPropertiesResponseSchema = z.object({
  settings: serverPropertySettingsSchema,
  advancedProperties: z.record(z.string().min(1).max(80), z.string().max(8192)),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  serverVersion: z.string().min(1).max(32),
  serverSoftware: serverSoftwareSchema,
  configuredPort: z.number().int().min(1).max(65535).nullable(),
  portStatus: serverPortStatusSchema,
  portErrorCode: serverPortErrorCodeSchema,
  presentKeys: z.array(z.string().max(80)).max(128),
  unknownKeys: z.array(z.string()).max(256),
  protectedProperties: z.array(z.object({ key: z.string().max(80), reason: z.string().max(240), configured: z.boolean() }).strict()).max(24),
  unsupportedKeys: z.array(z.string().max(80)).max(64),
  backups: z.array(serverPropertiesBackupSchema).max(20),
  restartRequired: z.boolean(),
}).strict()
export const serverPropertiesResultSchema = z.object({ properties: serverPropertiesResponseSchema }).strict()
export const serverPropertiesRestorePreviewSchema = z.object({
  backupId: z.string().uuid(),
  createdAt: z.string().datetime({ offset: true }),
  checksumValid: z.boolean(),
  backupSha256: z.string().regex(/^[a-f0-9]{64}$/),
  currentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  running: z.boolean(),
  restartRequiredAfterRestore: z.boolean(),
  otherContentDiffers: z.boolean(),
  changedSettings: z.array(z.object({ key: z.string().max(80), current: z.string().max(160), restored: z.string().max(160) }).strict()).max(64),
}).strict()
export const serverPropertiesRestorePreviewResultSchema = z.object({ preview: serverPropertiesRestorePreviewSchema }).strict()
export const serverPropertiesRestoreRequestSchema = z.object({ expectedCurrentSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export const serverPropertiesRestoreResultSchema = z.object({ properties: serverPropertiesResponseSchema, recoveryBackupId: z.string().uuid().nullable() }).strict()
export const serverPropertiesBackupIdParamSchema = z.object({ serverId: z.string().uuid(), backupId: z.string().uuid() }).strict()
export const serverFileEntrySchema = z.object({
  nodeView: z.enum(['browse','locked','worlds','backups','mods','plugins','properties','players']).optional(),
  name: z.string().min(1).max(255),
  path: z.string().max(2048),
  kind: z.enum(['folder', 'file', 'symlink', 'unsupported']),
  sizeBytes: z.number().int().nonnegative().nullable(),
  modifiedAt: z.string().datetime({ offset: true }).nullable(),
  contentState: z.enum(['editable', 'read-only', 'binary', 'oversized', 'protected', 'unsafe']),
  reason: z.string().max(180).nullable(),
  canRead: z.boolean(),
  canDownload: z.boolean(),
  canEdit: z.boolean(),
  canRename: z.boolean(),
  canTrash: z.boolean(),
}).strict()
// Wire additions are opt-in: old strict parsers never receive this field.
export const nodeProtectedRootNames = ['defaultconfigs','configurations','cache','bundler','datapacks','mods','plugins','world','world_nether','world_the_end','worlds','backup','backups','libraries','versions','EasyAuth'] as const
export type NodeProtectedRootName = typeof nodeProtectedRootNames[number]
export const serverFileListSchema = z.object({
  serverId: z.string().uuid(),
  path: z.string().max(2048),
  breadcrumbs: z.array(z.object({ name: z.string().max(255), path: z.string().max(2048) }).strict()).max(64),
  entries: z.array(serverFileEntrySchema).max(500),
  inventoryVersion: z.literal(2).optional(),
  protectedRoots: z.array(z.enum(nodeProtectedRootNames)).max(nodeProtectedRootNames.length).optional(),
  truncated: z.boolean(),
  trashCount: z.number().int().nonnegative(),
  canCreate: z.boolean(),
  canUpload: z.boolean(),
  mutationReason: z.string().max(180).nullable(),
  limits: fileLimitsSchema.optional(),
}).strict()
export const serverFileReadSchema = z.object({
  path: z.string().max(2048),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string().datetime({ offset: true }),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  text: z.string().max(FILE_LIMIT_HARD_CAPS.textBytes).nullable(),
  contentState: z.enum(['editable', 'read-only', 'binary', 'oversized', 'protected', 'unsafe']),
  reason: z.string().max(180).nullable(),
}).strict()
export const serverFileWriteSchema = z.object({ path: z.string().min(1).max(2048), text: z.string().max(FILE_LIMIT_HARD_CAPS.textBytes), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export const serverFileCreateSchema = z.object({ path: z.string().min(1).max(2048), kind: z.enum(['file', 'folder']), text: z.string().max(FILE_LIMIT_HARD_CAPS.textBytes).optional() }).strict().refine((value) => value.kind === 'file' || value.text === undefined)
export const serverFileRenameSchema = z.object({ path: z.string().min(1).max(2048), newName: z.string().min(1).max(255) }).strict()
export const serverFileMoveSchema = z.object({ sourcePath: z.string().min(1).max(2048), destinationDirectory: z.string().max(2048) }).strict()
export const serverFileTrashSchema = z.object({
  id: z.string().uuid(),
  name: z.string().max(255),
  originalPath: z.string().max(2048),
  kind: z.enum(['file', 'folder']),
  sizeBytes: z.number().int().nonnegative().nullable(),
  deletedAt: z.string().datetime({ offset: true }),
}).strict()
export const serverFileTrashListSchema = z.object({ items: z.array(serverFileTrashSchema).max(500) }).strict()
export const serverFileTrashResultSchema = z.object({ item: serverFileTrashSchema, inventory: serverFileListSchema }).strict()
export const serverFileTrashRestoreSchema = z.object({ id: z.string().uuid() }).strict()
export const serverFileRecoverySchema = z.object({ id: z.string().uuid(), path: z.string().max(2048), sizeBytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.string().datetime({ offset: true }) }).strict()
export const serverFileRecoveryListSchema = z.object({ items: z.array(serverFileRecoverySchema).max(100) }).strict()
export const serverFileRecoveryRestoreSchema = z.object({ expectedCurrentSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export const serverFilePathQuerySchema = z.object({ path: z.string().max(2048).default('') }).strict()
export const serverFileReadQuerySchema = z.object({ path: z.string().min(1).max(2048) }).strict()
export const serverFileIdParamSchema = z.object({ serverId: z.string().uuid(), id: z.string().uuid() }).strict()
export const serverWorldEntrySchema = z.object({
  name: z.string().max(255),
  path: z.string().max(2048),
  dimension: z.enum(['overworld', 'nether', 'end', 'custom']),
  state: z.enum(['available', 'missing', 'incomplete', 'unsafe']),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sizeComplete: z.boolean(),
  modifiedAt: z.string().datetime({ offset: true }).nullable(),
  backupAvailable: z.boolean(),
  reason: z.string().max(300).nullable(),
}).strict()
export const serverWorldsSchema = z.object({
  serverId: z.string().uuid(),
  status: z.enum(['available', 'unavailable']),
  levelName: z.string().max(2048).nullable(),
  levelNameSource: z.enum(['server.properties', 'minecraft-default', 'unavailable']),
  entries: z.array(serverWorldEntrySchema).max(100),
  reason: z.string().max(300).nullable(),
}).strict()
export const serverWorldsResultSchema = z.object({ worlds: serverWorldsSchema }).strict()
export const worldRenameRequestSchema = z.object({
  source: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  destination: z.string().regex(/^world(?:[-_][A-Za-z0-9][A-Za-z0-9_-]{0,47})?$/i),
  confirmation: z.string().max(160),
}).strict()
export const worldRenameResultSchema = z.object({
  operationId: z.string().uuid(), safetyBackupId: z.string().uuid(), sourcePath: z.string(), destinationPath: z.string(),
}).strict()

export const serverBackupSchema = z.object({
  id: z.string().uuid(),
  serverId: z.string().uuid(),
  kind: z.enum(['manual', 'pre-restore']),
  origin: z.enum(['manual', 'scheduled', 'system']),
  createdAt: z.string().datetime({ offset: true }),
  archiveSizeBytes: z.number().int().nonnegative(),
  manifestSizeBytes: z.number().int().nonnegative().optional(),
  archiveSha256: z.string().regex(/^[a-f0-9]{64}$/),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  entryCount: z.number().int().nonnegative().max(250_000),
  fileCount: z.number().int().nonnegative().max(250_000),
  totalFileBytes: z.number().int().nonnegative(),
  excludedCount: z.number().int().nonnegative(),
  deletionPending: z.boolean().optional(),
}).strict()
export const serverBackupsResultSchema = z.object({
  serverId: z.string().uuid(),
  items: z.array(serverBackupSchema).max(500),
  truncated: z.boolean(),
  storageUsedBytes: z.number().int().nonnegative(),
  storageLimitBytes: z.number().int().positive().nullable(),
  storageAvailableBytes: z.number().int().nonnegative().nullable(),
  quotaWarning: z.boolean(),
  userExclusionsActive: z.boolean().optional(),
  runtimeStatus: z.enum(['stopped', 'starting', 'running', 'stopping', 'crashed', 'error', 'external/unmanaged', 'unavailable']),
}).strict()
export type ServerBackupsInventory = z.infer<typeof serverBackupsResultSchema>
export const serverBackupCreateResultSchema = z.object({ backup: serverBackupSchema }).strict()
export const serverBackupIdParamSchema = z.object({ serverId: z.string().uuid(), backupId: z.string().uuid() }).strict()
export const serverBackupPreviewEntrySchema = z.object({
  path: z.string().max(4096),
  kind: z.enum(['file', 'directory']),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).strict()
export const serverBackupExcludedPathSchema = z.object({
  path: z.string().max(4096),
  reason: z.enum(['private-panel-data', 'private-system-data', 'private-credential', 'symlink', 'hardlink', 'special-file', 'nested-mount', 'unsafe-path', 'user-rule']),
}).strict()
export const serverBackupPreviewSchema = z.object({
  backup: serverBackupSchema,
  integrityValid: z.boolean(),
  serverStopped: z.boolean(),
  canRestore: z.boolean(),
  confirmationText: z.string().max(300),
  issue: z.string().max(300).nullable(),
  entries: z.array(serverBackupPreviewEntrySchema).max(100),
  entriesTruncated: z.boolean(),
  excludedPaths: z.array(serverBackupExcludedPathSchema).max(50),
  excludedPathsTruncated: z.boolean(),
}).strict()
export const serverBackupPreviewResultSchema = z.object({ preview: serverBackupPreviewSchema }).strict()
export const serverBackupRestoreRequestSchema = z.object({ confirmation: z.string().min(1).max(300) }).strict()
export const serverBackupRestoreResultSchema = z.object({
  ok: z.literal(true),
  restoreId: z.string().uuid(),
  backupId: z.string().uuid(),
  safetyBackupId: z.string().uuid(),
  restoredFileCount: z.number().int().nonnegative().max(250_000),
  restoredDirectoryCount: z.number().int().nonnegative().max(250_000),
  restoredBytes: z.number().int().nonnegative(),
  completedAt: z.string().datetime({ offset: true }),
  rollbackCleanupPending: z.boolean(),
}).strict()

export const serverAutomationFrequencySchema = z.enum(['daily', 'weekly'])
export const serverAutomationUpdateSchema = z.object({
  enabled: z.boolean(),
  frequency: serverAutomationFrequencySchema,
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  weekday: z.number().int().min(0).max(6).nullable(),
}).strict().superRefine((value, context) => {
  if ((value.frequency === 'daily' && value.weekday !== null) || (value.frequency === 'weekly' && value.weekday === null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['weekday'], message: 'Choose a weekday only for a weekly schedule.' })
  }
})
export const serverRestartScheduleUpdateSchema = z.object({
  enabled: z.boolean(),
  frequency: serverAutomationFrequencySchema,
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  weekday: z.number().int().min(0).max(6).nullable(),
  onlyWhenEmpty: z.boolean(),
  waitPolicy: z.enum(['skip', 'retry']),
  retryIntervalMinutes: z.number().int().min(1).max(30),
  waitDeadlineMinutes: z.number().int().min(1).max(180),
}).strict().superRefine((value, context) => {
  if ((value.frequency === 'daily' && value.weekday !== null) || (value.frequency === 'weekly' && value.weekday === null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['weekday'], message: 'Choose a weekday only for a weekly schedule.' })
  }
  if (value.retryIntervalMinutes > value.waitDeadlineMinutes) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['retryIntervalMinutes'], message: 'The retry interval must fit inside the wait deadline.' })
  }
})
export const serverAutomationJobSchema = z.object({
  id: z.string().uuid(),
  kind: z.literal('backup'),
  scheduledFor: z.string().datetime({ offset: true }),
  status: z.enum(['running', 'completed', 'failed', 'missed']),
  outcome: z.literal('no-changes').nullable().optional(),
  startedAt: z.string().datetime({ offset: true }).nullable(),
  finishedAt: z.string().datetime({ offset: true }).nullable(),
  backupId: z.string().uuid().nullable(),
  errorMessage: z.string().max(512).nullable(),
  acknowledgedAt: z.string().datetime({ offset: true }).nullable(),
  createdAt: z.string().datetime({ offset: true }),
}).strict()
export const serverRestartJobSchema = z.object({
  id: z.string().uuid(),
  scheduledFor: z.string().datetime({ offset: true }),
  status: z.enum(['running', 'executed', 'skipped', 'deferred', 'failed', 'interrupted', 'missed']),
  outcome: z.enum(['pending', 'completed', 'players-online', 'player-count-unknown', 'server-offline', 'unmanaged', 'conflict', 'pending-restore', 'pending-removal', 'deadline-reached', 'missed', 'interrupted', 'restart-failed', 'schedule-changed']),
  startedAt: z.string().datetime({ offset: true }).nullable(),
  finishedAt: z.string().datetime({ offset: true }).nullable(),
  nextAttemptAt: z.string().datetime({ offset: true }).nullable(),
  deadlineAt: z.string().datetime({ offset: true }),
  errorMessage: z.string().max(512).nullable(),
  createdAt: z.string().datetime({ offset: true }),
}).strict()
export const serverAutomationSchema = z.object({
  serverId: z.string().uuid(),
  enabled: z.boolean(),
  frequency: serverAutomationFrequencySchema,
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  weekday: z.number().int().min(0).max(6).nullable(),
  timeZone: z.string().min(1).max(100),
  nextRunAt: z.string().datetime({ offset: true }).nullable(),
  lastRunAt: z.string().datetime({ offset: true }).nullable(),
  lastStatus: z.enum(['completed', 'failed', 'missed']).nullable(),
  lastError: z.string().max(512).nullable(),
  unacknowledgedCount: z.number().int().nonnegative(),
  jobs: z.array(serverAutomationJobSchema).max(100),
  restartSchedule: z.object({
    enabled: z.boolean(),
    frequency: serverAutomationFrequencySchema,
    localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    weekday: z.number().int().min(0).max(6).nullable(),
    timeZone: z.string().min(1).max(100),
    onlyWhenEmpty: z.boolean(),
    waitPolicy: z.enum(['skip', 'retry']),
    retryIntervalMinutes: z.number().int().min(1).max(30),
    waitDeadlineMinutes: z.number().int().min(1).max(180),
    nextRunAt: z.string().datetime({ offset: true }).nullable(),
    lastRunAt: z.string().datetime({ offset: true }).nullable(),
    lastStatus: z.enum(['executed', 'skipped', 'deferred', 'failed', 'interrupted', 'missed']).nullable(),
    lastOutcome: z.string().max(64).nullable(),
  }).strict(),
  restartJobs: z.array(serverRestartJobSchema).max(100),
}).strict()
export const serverAutomationResultSchema = z.object({ automation: serverAutomationSchema }).strict()
export const serverAutomationJobIdParamSchema = z.object({ serverId: z.string().uuid(), jobId: z.string().uuid() }).strict()

export const serverHistoryScopeSchema = z.union([z.literal('all'), z.string().uuid()])
export const serverHistoryCalendarQuerySchema = z.object({
  scope: serverHistoryScopeSchema.default('all'),
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
}).strict()
export const serverHistoryDayQuerySchema = z.object({
  scope: serverHistoryScopeSchema.default('all'),
  date: z.string().regex(datePattern),
}).strict()
export const serverHistoryCalendarDaySchema = z.object({
  date: z.string().regex(datePattern),
  status: z.enum(['observed', 'partial', 'no-data', 'future']),
  sampleCount: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  firstSampleAt: z.string().datetime({ offset: true }).nullable(),
  lastSampleAt: z.string().datetime({ offset: true }).nullable(),
  coveragePercent: z.number().finite().min(0).max(100),
}).strict()
export const serverHistoryCalendarSchema = z.object({
  scope: serverHistoryScopeSchema,
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
  timeZone: z.string(),
  days: z.array(serverHistoryCalendarDaySchema).max(31),
}).strict()
export const serverHistoryPointSchema = z.object({
  observedAt: z.string().datetime({ offset: true }),
  sampleCount: z.number().int().positive(),
  serverCount: z.number().int().positive(),
  cpuAveragePercent: nullablePercent,
  memoryPeakBytes: nullableBytes,
  playersPeak: z.number().int().nonnegative().nullable(),
  uptimePeakSeconds: z.number().int().nonnegative().nullable(),
}).strict()
export const serverHistoryEventSchema = z.object({
  id: z.number().int().positive(),
  serverId: z.string().uuid(),
  serverName: z.string().max(255),
  occurredAt: z.string().datetime({ offset: true }),
  category: z.enum(['server', 'player', 'moderation']),
  eventType: z.string().max(80),
  description: z.string().max(300),
  rawMessage: z.string().max(8192).nullable(),
  confidence: z.enum(['high', 'medium']),
  source: z.enum(['owned-log', 'panel-process']),
}).strict()
export const serverHistorySessionSchema = z.object({
  id: z.string().uuid(),
  serverId: z.string().uuid(),
  serverName: z.string().max(255),
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }).nullable(),
  outcome: z.enum(['running', 'stopped', 'crashed', 'interrupted']),
  uptimeSeconds: z.number().int().nonnegative().nullable(),
  durationInDaySeconds: z.number().int().nonnegative(),
}).strict()
export const serverHistoryDaySchema = z.object({
  scope: serverHistoryScopeSchema,
  date: z.string().regex(datePattern),
  timeZone: z.string(),
  status: z.enum(['observed', 'partial', 'no-data', 'future']),
  summary: z.object({
    sampleCount: z.number().int().nonnegative(),
    firstSampleAt: z.string().datetime({ offset: true }).nullable(),
    lastSampleAt: z.string().datetime({ offset: true }).nullable(),
    coveragePercent: z.number().finite().min(0).max(100),
    cpuAveragePercent: nullablePercent,
    cpuMaximumPercent: nullablePercent,
    memoryPeakBytes: nullableBytes,
    playersPeak: z.number().int().nonnegative().nullable(),
    uptimeSeconds: z.number().int().nonnegative(),
    sessionCount: z.number().int().nonnegative(),
  }).strict().nullable(),
  points: z.array(serverHistoryPointSchema).max(3000),
  events: z.array(serverHistoryEventSchema).max(500),
  eventsTruncated: z.boolean(),
  sessions: z.array(serverHistorySessionSchema).max(200),
  sessionsTruncated: z.boolean(),
  window: z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }), durationMs: z.number().int().positive() }).strict(),
}).strict()
export const serverZipImportPreviewSchema = z.object({
  token: z.string().uuid(),
  uploadName: z.string().min(1).max(255),
  compressedBytes: z.number().int().nonnegative(),
  extractedBytes: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  rootFolder: z.string().nullable(),
  software: serverSoftwareSchema,
  version: z.string().nullable(),
  requiredJavaMajor: z.number().int().positive().nullable(),
  jarName: z.string().nullable(),
  port: z.number().int().min(1).max(65535).nullable(),
  eula: serverEulaSchema,
  worldFolders: z.array(z.string()).max(20),
  supported: z.boolean(),
  unsupportedReason: z.string().max(300).nullable(),
  excludedPaths: z.array(z.string().max(300)).max(50),
  excludedPathsTruncated: z.boolean(),
  warnings: z.array(z.string().max(300)).max(20),
}).strict()
export const serverZipImportUploadResultSchema = z.object({ preview: serverZipImportPreviewSchema }).strict()
export const serverZipImportIdParamSchema = z.object({ token: z.string().uuid() }).strict()
export const serverZipImportPublishSchema = z.object({
  token: z.string().uuid(),
  name: z.string().trim().min(1).max(60),
  javaPath: z.string().trim().min(1).max(1024),
  minMemoryMb: z.number().int().min(512).max(131072),
  maxMemoryMb: z.number().int().min(512).max(131072),
  acceptEula: z.boolean(),
  trustExecutable: z.literal(true),
  startAfterImport: z.boolean(),
}).strict().refine((value) => value.maxMemoryMb >= value.minMemoryMb, {
  path: ['maxMemoryMb'], message: 'Maximum memory must be at least the minimum memory.',
}).refine((value) => !value.startAfterImport || value.acceptEula, {
  path: ['startAfterImport'], message: 'Accept the Minecraft EULA before choosing to start this server after import.',
})
export const serverZipImportPublishResultSchema = z.object({ server: localServerSummarySchema, importState: z.enum(['published']), started: z.boolean(), startError: z.string().nullable() }).strict()
export const serverRemovalRequestSchema = z.object({ mode: z.enum(['unregister', 'permanent']), confirmation: z.string().trim().min(1).max(60) }).strict()
export const serverRemovalIdParamSchema = z.object({ id: z.string().uuid() }).strict()
export const serverRemovalRetrySchema = z.object({ confirmation: z.string().trim().min(1).max(60) }).strict()
export const serverRemovalOperationSchema = z.object({
  id: z.string().uuid(), serverId: z.string().uuid(), serverName: z.string(), mode: z.enum(['unregister', 'permanent']),
  state: z.enum(['prepared', 'quarantined', 'purging', 'unregistered', 'purged', 'failed', 'recovery-required']),
  errorCode: z.string().nullable(), errorMessage: z.string().nullable(),
  createdAt: z.string().datetime({ offset: true }), updatedAt: z.string().datetime({ offset: true }),
}).strict()
export const serverRemovalOperationListSchema = z.object({ operations: z.array(serverRemovalOperationSchema).max(100) }).strict()
export const serverRemovalResultSchema = z.object({ operation: serverRemovalOperationSchema }).strict()
export const serverHistoryCalendarResultSchema = z.object({ calendar: serverHistoryCalendarSchema }).strict()
export const serverHistoryDayResultSchema = z.object({ day: serverHistoryDaySchema }).strict()
export const javaRuntimeSchema = z.object({
  path: z.string(),
  version: z.string(),
  major: z.number().int().positive(),
  vendor: z.string().nullable(),
  source: z.enum(['discovered', 'custom']),
})
export const javaRuntimeListSchema = z.object({ runtimes: z.array(javaRuntimeSchema) })
export const javaProbeRequestSchema = z.object({ path: z.string().trim().min(1).max(1024) }).strict()

export const calendarQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
})

export const dateParamSchema = z.object({ date: z.string().regex(datePattern) })
export const userIdParamSchema = z.object({ userId: z.string().uuid() }).strict()

export const historyQuerySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  limit: z.coerce.number().int().min(1).max(500).default(360),
})

export const machineStorageQuerySchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  volumeId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(240),
}).strict().superRefine((value, context) => {
  const now = Date.now()
  const from = value.from ? Date.parse(value.from) : now - 24 * 60 * 60 * 1000
  const to = value.to ? Date.parse(value.to) : now
  if (from > to) context.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'The storage history end must follow its start.' })
  if (to - from > 30 * 24 * 60 * 60 * 1000 || from < now - 30 * 24 * 60 * 60 * 1000) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['from'], message: 'Storage history is limited to the last thirty days.' })
  }
  if (to > now + 5 * 60 * 1000) context.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'Storage history cannot extend into the future.' })
})

export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
})

export type MachineMetricSample = z.infer<typeof machineMetricSampleSchema>
export type MachineHost = z.infer<typeof machineHostSchema>
export type PublicHealth = z.infer<typeof publicHealthSchema>
export type MachineCurrent = z.infer<typeof machineCurrentSchema>
export type MachineStorage = z.infer<typeof machineStorageSchema>
export type MachineResourcePoint = z.infer<typeof machineResourcePointSchema>
export type MachineHistory = z.infer<typeof machineHistorySchema>
export type MonitoringSettings = z.infer<typeof monitoringSettingsSchema>
export type BackupSettingsResult = z.infer<typeof backupSettingsResultSchema>
export type MachineCalendarDay = z.infer<typeof machineCalendarDaySchema>
export type MachineCalendar = z.infer<typeof machineCalendarSchema>
export type MachineEvent = z.infer<typeof machineEventSchema>
export type ActivityCategory = z.infer<typeof activityCategorySchema>
export type ActivityQuery = z.infer<typeof activityQuerySchema>
export type ActivityItem = z.infer<typeof activityItemSchema>
export type ActivityResponse = z.infer<typeof activityResponseSchema>
export type NotificationItem = z.infer<typeof notificationItemSchema>
export type NotificationsResponse = z.infer<typeof notificationsResponseSchema>
export type MachineDay = z.infer<typeof machineDaySchema>
export type UserRole = z.infer<typeof userRoleSchema>
export type LandingPage = z.infer<typeof landingPageSchema>
export type UserPreferences = z.infer<typeof userPreferencesSchema>
export type UserPreferencesUpdate = z.infer<typeof userPreferencesUpdateSchema>
export type AuthUser = z.infer<typeof authUserSchema>
export type AuthMe = z.infer<typeof authMeSchema>
export type AdminUser = z.infer<typeof adminUserSchema>
export type AuditRecord = z.infer<typeof auditRecordSchema>
export type RegisteredServer = z.infer<typeof registeredServerSchema>
export type ServerInventory = z.infer<typeof serverInventorySchema>
export type UnregisteredServer = z.infer<typeof unregisteredServerSchema>
export type LocalServerSummary = z.infer<typeof localServerSummarySchema>
export type ServerMetadataUpdate = z.infer<typeof serverMetadataUpdateSchema>
export type ServerAccessPermissions = z.infer<typeof serverAccessPermissionsSchema>
export type FileAccessOperation = z.infer<typeof fileAccessOperationSchema>
export type MemberFileOperation = z.infer<typeof memberFileOperationSchema>
export type FileAccessRule = z.infer<typeof fileAccessRuleSchema>
export type ServerFileAccess = z.infer<typeof serverFileAccessSchema>
export type ServerFileAccessUpdate = z.infer<typeof serverFileAccessUpdateSchema>
export type ServerAccessGrantUser = z.infer<typeof serverAccessGrantUserSchema>
export type ServerImportPreview = z.infer<typeof serverImportPreviewSchema>
export type ServerZipImportPreview = z.infer<typeof serverZipImportPreviewSchema>
export type ServerRemovalOperation = z.infer<typeof serverRemovalOperationSchema>
export type ServerTemplateInput = z.infer<typeof serverTemplateInputSchema>
export type ServerTemplate = z.infer<typeof serverTemplateSchema>
export type JavaRuntime = z.infer<typeof javaRuntimeSchema>
export type InstallSoftware = z.infer<typeof installSoftwareSchema>
export type InstallCatalog = z.infer<typeof installCatalogSchema>
export type ServerInstallRequest = z.infer<typeof serverInstallRequestSchema>
export type InstallOperation = z.infer<typeof installOperationSchema>
export type NativeLoaderCorrectionPreview = z.infer<typeof nativeLoaderCorrectionPreviewSchema>
export type NativeLoaderCorrectionRequest = z.infer<typeof nativeLoaderCorrectionRequestSchema>
export type ServerSoftwareChangeRequest = z.infer<typeof serverSoftwareChangeRequestSchema>
export type ServerSoftwareCorrectionRequest = z.infer<typeof serverSoftwareCorrectionRequestSchema>
export type ServerSoftwareDetection = z.infer<typeof serverSoftwareDetectionSchema>
export type ServerRuntime = z.infer<typeof serverRuntimeSchema>
export type JvmOptions = z.infer<typeof jvmOptionsSchema>
export type ServerRuntimeSettings = z.infer<typeof serverRuntimeSettingsSchema>
export type ServerRuntimeSettingsUpdate = z.infer<typeof serverRuntimeSettingsUpdateSchema>
export type ServerStatus = z.infer<typeof serverStatusSchema>
export type DashboardPlayerSummary = z.infer<typeof dashboardPlayerSummarySchema>
export type ServerSoftware = z.infer<typeof serverSoftwareSchema>
export type ServerPlayerList = z.infer<typeof serverPlayerListSchema>
export type ServerPlayerAction = z.infer<typeof serverPlayerActionSchema>
export type ServerPlayerActionResult = z.infer<typeof serverPlayerActionResultSchema>
export type ServerModEntry = z.infer<typeof serverModEntrySchema>
export type ServerModsInventory = z.infer<typeof serverModsInventorySchema>
export type ServerConsoleEntry = z.infer<typeof serverConsoleEntrySchema>
export type ServerConsoleSession = z.infer<typeof serverConsoleSessionSchema>
export type ServerConsoleResponse = z.infer<typeof serverConsoleResponseSchema>
export type ServerPropertySettings = z.infer<typeof serverPropertySettingsSchema>
export type ServerPropertiesUpdate = z.infer<typeof serverPropertiesUpdateSchema>
export type ServerPropertiesResponse = z.infer<typeof serverPropertiesResponseSchema>
export type ServerPropertiesRestorePreview = z.infer<typeof serverPropertiesRestorePreviewSchema>
export type ServerFileEntry = z.infer<typeof serverFileEntrySchema>
export type ServerFileList = z.infer<typeof serverFileListSchema>
export type ServerFileRead = z.infer<typeof serverFileReadSchema>
export type ServerFileTrash = z.infer<typeof serverFileTrashSchema>
export type ServerFileRecovery = z.infer<typeof serverFileRecoverySchema>
export type ServerWorldEntry = z.infer<typeof serverWorldEntrySchema>
export type ServerWorlds = z.infer<typeof serverWorldsSchema>
export type ServerBackup = z.infer<typeof serverBackupSchema>
export type ServerBackupPreview = z.infer<typeof serverBackupPreviewSchema>
export type ServerBackupRestoreResult = z.infer<typeof serverBackupRestoreResultSchema>
export type ServerAutomation = z.infer<typeof serverAutomationSchema>
export type ServerAutomationUpdate = z.infer<typeof serverAutomationUpdateSchema>
export type ServerAutomationJob = z.infer<typeof serverAutomationJobSchema>
export type ServerRestartScheduleUpdate = z.infer<typeof serverRestartScheduleUpdateSchema>
export type ServerRestartJob = z.infer<typeof serverRestartJobSchema>
export type ServerHistoryCalendar = z.infer<typeof serverHistoryCalendarSchema>
export type ServerHistoryCalendarDay = z.infer<typeof serverHistoryCalendarDaySchema>
export type ServerHistoryScope = z.infer<typeof serverHistoryScopeSchema>
export type ServerHistoryPoint = z.infer<typeof serverHistoryPointSchema>
export type ServerHistoryEvent = z.infer<typeof serverHistoryEventSchema>
export type ServerHistorySession = z.infer<typeof serverHistorySessionSchema>
export type ServerHistoryDay = z.infer<typeof serverHistoryDaySchema>
export { compareMinecraftVersions, serverPropertyAvailable, serverPropertiesCatalog } from './server-properties-catalog.js'
export type { ServerPropertyCatalogEntry, ServerPropertyCatalogKey, ServerPropertyCategory, ServerPropertyKind, ServerPropertySoftware } from './server-properties-catalog.js'

export const backupPolicySchema = z.object({
  skipUnchanged: z.boolean(),
  exclusions: z.array(z.string().min(1).max(4096)).max(100),
}).strict()
export const backupDeleteRequestSchema = z.object({ confirmation: z.string().max(100) }).strict()
export const backupInventorySchema = z.array(z.object({
  serverId: z.string().uuid(), serverName: z.string(), archived: z.boolean(), backup: serverBackupSchema,
}).strict()).max(2000)

export const backupDeleteResultSchema = z.object({ backupId: z.string().uuid(), deleted: z.literal(true) }).strict()

export const backupPolicyPreviewSchema = z.object({
  entryCount: z.number().int().nonnegative(), totalBytes: z.number().int().nonnegative(),
  excludedCount: z.number().int().nonnegative(), excluded: z.array(serverBackupExcludedPathSchema).max(1000),
  truncated: z.boolean(), rules: z.array(z.string()).max(100),
  sample: z.array(z.object({ path: z.string().max(4096), kind: z.enum(['file', 'directory']), sizeBytes: z.number().int().nonnegative() }).strict()).max(100).optional(),
}).strict()

export const backupInventoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(500),
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  archived: z.enum(['true', 'false']).optional(),
}).strict()

export const worldTrashItemSchema = z.object({
  id: z.string().uuid(), name: z.string(), originalPath: z.string(), sizeBytes: z.number().int().nonnegative(),
  deletedAt: z.string().datetime(), safetyBackupId: z.string().uuid(), canRename: z.boolean(), pending: z.boolean(), phase: z.string(),
}).strict()
export type WorldTrashItem = z.infer<typeof worldTrashItemSchema>
export const worldTrashListSchema = z.object({items:z.array(worldTrashItemSchema)}).strict()
export const worldTrashMoveSchema = worldRenameRequestSchema.pick({source:true,confirmation:true})
export const worldTrashRestoreSchema = z.object({destination:z.string().min(1).max(64).optional(),confirmation:z.string().max(160)}).strict()
export const worldTrashConfirmSchema = z.object({confirmation:z.string().max(160)}).strict()
export const worldTrashResultSchema = z.object({id:z.string().uuid(),safetyBackupId:z.string().uuid()}).strict()

// Supervisor-owned configuration IDs are opaque selectors, never executable paths.
export const nodeJavaId = z.string().regex(/^j1-[a-f0-9]{64}$/)
export const nodeLaunchProfile = z.object({javaVersion:z.string().max(120).nullable().optional(),javaMajor:z.number().int().positive().nullable(),minMemoryMb:z.number().int(),maxMemoryMb:z.number().int(),jvmOptions:jvmOptionsSchema}).strict()
export const nodeRuntimeSettings = z.object({
  settings:serverRuntimeSettingsSchema.extend({javaPath:nodeJavaId.nullable()}),
  runtimes:z.array(javaRuntimeSchema.extend({path:nodeJavaId})).max(128), active:nodeLaunchProfile.nullable(),
}).strict()
export const nodeSoftwareProgress = z.object({id:z.string().uuid(), phase:z.enum(['backup','catalog','downloading','validating','publishing']),
  percent:z.number().int().min(0).max(100).nullable(), cancellable:z.boolean()}).strict()
export const nodeSoftwareInfo = serverSoftwareDetectionResultSchema.extend({ javaMajor:z.number().int().positive().nullable(), progress:nodeSoftwareProgress.nullable() }).strict()
export const nodeTaskDefinition=z.object({action:z.enum(['start','stop','restart','backup']),frequency:z.enum(['once','daily','weekly']),
  enabled:z.boolean(),at:z.string().datetime({offset:true}).nullable(),localTime:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  weekday:z.number().int().min(0).max(6).nullable(),timeZone:z.string().min(1).max(80)}).strict()
export type NodeTaskDefinition=z.infer<typeof nodeTaskDefinition>
export const nodeTaskList=z.object({tasks:z.array(nodeTaskDefinition.extend({id:z.string().uuid(),next:z.string().datetime().nullable()})).max(32),
  history:z.array(z.object({id:z.string().uuid(),task:z.string().uuid(), action:nodeTaskDefinition.shape.action,scheduled:z.string().datetime(),
  finished:z.string().datetime().nullable(),result:z.enum(['running','succeeded','failed','missed','interrupted']),code:z.string().max(80).nullable()}).strict()).max(50)}).strict()
export * from './delegation.js'
