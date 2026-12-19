import { z } from 'zod';
import { isSafeIdentifier } from './paths.js';

export const CapabilityStatusSchema = z.enum([
  'AVAILABLE',
  'AVAILABLE_WITH_CONFIGURATION',
  'OPTIONAL',
  'UNSUPPORTED',
  'BLOCKED_BY_ADMIN_PERMISSIONS',
]);
export type CapabilityStatus = z.infer<typeof CapabilityStatusSchema>;

export const SafeIdentifierSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isSafeIdentifier, {
    message:
      'Identifier must use lowercase letters, digits, hyphens, underscores, or single dots.',
  });

export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
});
export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export const EnvEnvironmentSchema = z.enum(['production', 'preview', 'development']);
export type EnvEnvironment = z.infer<typeof EnvEnvironmentSchema>;

export const EnvScopeSchema = z.enum(['runtime', 'build']);
export type EnvScope = z.infer<typeof EnvScopeSchema>;

export const EnvVarInputSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Environment variable key must be a valid identifier.'),
  value: z.string().max(32_768),
  environment: EnvEnvironmentSchema.default('production'),
  scope: EnvScopeSchema.default('runtime'),
  isSecret: z.boolean().default(false),
});
export type EnvVarInput = z.infer<typeof EnvVarInputSchema>;

export const HealthCheckTypeSchema = z.enum(['http', 'tcp', 'process', 'command']);
export type HealthCheckType = z.infer<typeof HealthCheckTypeSchema>;

export const HealthCheckConfigSchema = z.object({
  type: HealthCheckTypeSchema.default('http'),
  path: z.string().startsWith('/').default('/health'),
  intervalMs: z.number().int().min(1_000).max(300_000).default(15_000),
  timeoutMs: z.number().int().min(500).max(60_000).default(5_000),
  successThreshold: z.number().int().min(1).max(10).default(1),
  failureThreshold: z.number().int().min(1).max(20).default(3),
  startupGracePeriodMs: z.number().int().min(0).max(300_000).default(30_000),
});
export type HealthCheckConfig = z.infer<typeof HealthCheckConfigSchema>;

export const RestartPolicySchema = z.enum(['always', 'on_failure', 'never']);
export type RestartPolicy = z.infer<typeof RestartPolicySchema>;
