import { z } from 'zod';
import { RESOURCE_NAME_PATTERN } from './format';

export const passwordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(128)
  .refine((v) => /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9]/.test(v), {
    message: 'Password must include upper-case, lower-case and numeric characters',
  });

export const registerSchema = z.object({
  email: z.string().email().max(254),
  password: passwordSchema,
  name: z.string().min(1).max(100),
  organizationName: z.string().min(2).max(80).optional(),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
  mfaToken: z.string().regex(/^\d{6}$/).optional(),
  mfaChallenge: z.string().optional(),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const createDatabaseSchema = z.object({
  provider: z.string().min(1),
  name: z.string().regex(RESOURCE_NAME_PATTERN, 'Use 3-40 lowercase letters, numbers and hyphens, starting with a letter'),
  engine: z.enum(['MONGODB', 'POSTGRESQL', 'MYSQL']).optional(),
  region: z.string().min(1),
  plan: z.string().min(1).optional(),
  tier: z.string().optional(),
  storageGb: z.number().int().positive().max(16384).optional(),
  highAvailability: z.boolean().optional(),
});
export type CreateDatabaseInput = z.infer<typeof createDatabaseSchema>;

export const contactSalesSchema = z.object({
  name: z.string().min(1).max(100),
  email: z.string().email().max(254),
  company: z.string().min(1).max(120),
  teamSize: z.string().max(40).optional(),
  message: z.string().min(10).max(4000),
});
export type ContactSalesInput = z.infer<typeof contactSalesSchema>;

export const API_KEY_SCOPES = [
  'databases:read',
  'databases:write',
  'databases:delete',
  'backups:read',
  'backups:write',
  'storage:read',
  'storage:write',
  'usage:read',
  'billing:read',
  'providers:read',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
