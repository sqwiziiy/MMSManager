import { z } from 'zod'

export const publicHealthSchema = z.object({
  service: z.literal('mmsmanager-local-api'),
  status: z.literal('ok'),
  setupRequired: z.boolean(),
})

export const userRoleSchema = z.enum(['administrator', 'member'])
export const landingPageSchema = z.enum(['dashboard', 'machine'])

const usernameSchema = z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/)
const displayNameSchema = z.string().trim().min(1).max(60)
const passwordSchema = z.string().min(14).max(128)

export const bootstrapSchema = z.object({
  token: z.string().min(40).max(80),
  username: usernameSchema,
  displayName: displayNameSchema,
  password: passwordSchema,
  confirmPassword: z.string().min(14).max(128),
}).strict().refine((value) => value.password === value.confirmPassword, {
  path: ['confirmPassword'], message: 'Passwords do not match.',
})

export const loginSchema = z.object({
  username: usernameSchema,
  password: z.string().min(1).max(128),
}).strict()

export const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
  confirmPassword: z.string().min(14).max(128),
}).strict().refine((value) => value.newPassword === value.confirmPassword, {
  path: ['confirmPassword'], message: 'Passwords do not match.',
})

export const userCreateSchema = z.object({
  username: usernameSchema,
  displayName: displayNameSchema,
  password: passwordSchema,
  role: userRoleSchema,
}).strict()

export const userUpdateSchema = z.object({
  role: userRoleSchema,
  enabled: z.boolean(),
}).strict()
export const userDeleteRequestSchema = z.object({ confirmation: z.string().min(1).max(32) }).strict()
export const userDeleteResultSchema = z.object({ ok: z.literal(true), avatarCleanup: z.enum(['done', 'pending']) }).strict()

export const userPasswordResetSchema = z.object({ password: passwordSchema }).strict()
export const profileUpdateSchema = z.object({ displayName: displayNameSchema }).strict()
export const userPreferencesSchema = z.object({
  compactNavigation: z.boolean(),
  defaultLanding: landingPageSchema,
  language: z.enum(['en', 'ru']).default('en'),
  theme: z.enum(['dark', 'light', 'system']).default('dark'),
  accent: z.enum(['moss', 'blue', 'clay']).default('moss'),
  density: z.enum(['comfortable', 'compact']).default('comfortable'),
  reducedMotion: z.boolean().default(false),
}).strict()
export const userPreferencesUpdateSchema = z.object({
  compactNavigation: z.boolean().optional(),
  defaultLanding: landingPageSchema.optional(),
  language: z.enum(['en', 'ru']).optional(),
  theme: z.enum(['dark', 'light', 'system']).optional(),
  accent: z.enum(['moss', 'blue', 'clay']).optional(),
  density: z.enum(['comfortable', 'compact']).optional(),
  reducedMotion: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: 'At least one preference is required.' })
export const workspacePreferencesSchema = z.object({
  displayName: z.string().trim().min(1).max(60),
  defaultLanding: landingPageSchema,
}).strict()

export const authUserSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  displayName: z.string(),
  role: userRoleSchema,
  enabled: z.boolean(),
  mustChangePassword: z.boolean().default(false),
  createdAt: z.string().datetime({ offset: true }),
  lastLoginAt: z.string().datetime({ offset: true }).nullable(),
  avatarUrl: z.string().nullable(),
  preferences: userPreferencesSchema,
})

export const authSessionSchema = z.object({
  id: z.string(),
  createdAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }),
  current: z.boolean(),
})

export const authMeSchema = z.object({
  user: authUserSchema,
  workspace: workspacePreferencesSchema,
  sessions: z.array(authSessionSchema),
})

export const adminUserSchema = authUserSchema.extend({
  activeSessionCount: z.number().int().nonnegative(),
})
export const adminUsersSchema = z.object({ users: z.array(adminUserSchema) })
export const adminUserResultSchema = z.object({ user: adminUserSchema })
export const apiAckSchema = z.object({ ok: z.literal(true), signInAgain: z.boolean().optional() })
export const auditRecordSchema = z.object({
  id: z.number().int().positive(),
  action: z.string(),
  outcome: z.enum(['success', 'failure']),
  occurredAt: z.string().datetime({ offset: true }),
  actor: z.string().nullable(),
  subject: z.string().nullable(),
})
export const auditRecordsSchema = z.object({ events: z.array(auditRecordSchema) })
