import { z } from 'zod';
import { AuthorizationError } from './errors.js';

export const USER_ROLES = ['owner', 'admin', 'developer', 'read_only'] as const;
export const UserRoleSchema = z.enum(USER_ROLES);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const PERMISSIONS = [
  'projects:read',
  'projects:write',
  'projects:delete',
  'apps:read',
  'apps:write',
  'apps:delete',
  'apps:control',
  'deployments:read',
  'deployments:create',
  'deployments:cancel',
  'deployments:rollback',
  'logs:read',
  'env:read_keys',
  'env:write',
  'domains:read',
  'domains:write',
  'jobs:read',
  'jobs:write',
  'runtimes:read',
  'runtimes:write',
  'backups:read',
  'backups:write',
  'settings:read',
  'settings:write',
  'users:read',
  'users:write',
  'audit:read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const READ_ONLY_PERMISSIONS: readonly Permission[] = [
  'projects:read',
  'apps:read',
  'deployments:read',
  'logs:read',
  'env:read_keys',
  'domains:read',
  'jobs:read',
  'runtimes:read',
  'settings:read',
];

const DEVELOPER_PERMISSIONS: readonly Permission[] = [
  ...READ_ONLY_PERMISSIONS,
  'projects:write',
  'apps:write',
  'apps:control',
  'deployments:create',
  'deployments:cancel',
  'deployments:rollback',
  'env:write',
  'domains:write',
  'jobs:write',
];

const ADMIN_PERMISSIONS: readonly Permission[] = [
  ...DEVELOPER_PERMISSIONS,
  'projects:delete',
  'apps:delete',
  'runtimes:write',
  'backups:read',
  'backups:write',
  'settings:write',
  'users:read',
  'audit:read',
];

const OWNER_PERMISSIONS: readonly Permission[] = [...PERMISSIONS];

export const ROLE_PERMISSIONS: Readonly<Record<UserRole, ReadonlySet<Permission>>> = {
  read_only: new Set(READ_ONLY_PERMISSIONS),
  developer: new Set(DEVELOPER_PERMISSIONS),
  admin: new Set(ADMIN_PERMISSIONS),
  owner: new Set(OWNER_PERMISSIONS),
};

export function hasPermission(role: UserRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function assertPermission(role: UserRole, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    throw new AuthorizationError(
      `Role '${role}' lacks required permission '${permission}'.`,
      { role, permission },
    );
  }
}
