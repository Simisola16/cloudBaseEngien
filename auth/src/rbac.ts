import { UserRole, OrganizationRole } from '@cloudbase/shared';

/**
 * Granular permission catalogue. Roles map to sets of permissions; API keys carry a
 * subset as scopes. "admin:*" permissions are only ever granted to platform staff.
 */
export const PERMISSIONS = [
  'databases:read',
  'databases:write',
  'databases:delete',
  'backups:read',
  'backups:write',
  'storage:read',
  'storage:write',
  'billing:read',
  'billing:write',
  'usage:read',
  'api-keys:read',
  'api-keys:write',
  'team:read',
  'team:write',
  'org:write',
  'support:read',
  'support:write',
  'providers:read',
  'admin:read',
  'admin:write',
  'admin:providers',
  'admin:credentials',
  'admin:pricing',
  'admin:support',
  'admin:super',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const readOnly: Permission[] = ['databases:read', 'backups:read', 'storage:read', 'usage:read', 'providers:read', 'support:read', 'team:read'];

const developer: Permission[] = [
  ...readOnly,
  'databases:write',
  'backups:write',
  'storage:write',
  'api-keys:read',
  'api-keys:write',
  'support:write',
];

const orgAdmin: Permission[] = [
  ...developer,
  'databases:delete',
  'team:write',
  'org:write',
  'billing:read',
];

const orgOwner: Permission[] = [...orgAdmin, 'billing:write'];

const billing: Permission[] = ['billing:read', 'billing:write', 'usage:read', 'providers:read', 'support:read', 'support:write', 'team:read'];

const supportAgent: Permission[] = ['admin:read', 'admin:support', 'support:read', 'support:write'];

const platformAdmin: Permission[] = [
  ...supportAgent,
  'admin:write',
  'admin:providers',
  'admin:pricing',
  'providers:read',
];

const superAdmin: Permission[] = [...platformAdmin, 'admin:credentials', 'admin:super'];

export const ROLE_PERMISSIONS: Record<UserRole, readonly Permission[]> = {
  CUSTOMER: readOnly,
  ORGANIZATION_OWNER: orgOwner,
  ORGANIZATION_ADMIN: orgAdmin,
  DEVELOPER: developer,
  BILLING_MANAGER: billing,
  SUPPORT_AGENT: supportAgent,
  PLATFORM_ADMIN: platformAdmin,
  SUPER_ADMIN: superAdmin,
};

export function permissionsForRole(role: UserRole): readonly Permission[] {
  return ROLE_PERMISSIONS[role] ?? [];
}

export function roleHasPermission(role: UserRole, permission: Permission): boolean {
  return permissionsForRole(role).includes(permission);
}

/** Effective permissions of a user = tenant role permissions (when acting in an org) + platform role permissions. */
export function effectivePermissions(platformRole: UserRole, orgRole?: OrganizationRole | null): Set<Permission> {
  const set = new Set<Permission>(permissionsForRole(platformRole));
  if (orgRole) for (const p of permissionsForRole(orgRole as UserRole)) set.add(p);
  return set;
}

export function isPlatformStaff(role: UserRole): boolean {
  return role === UserRole.SUPPORT_AGENT || role === UserRole.PLATFORM_ADMIN || role === UserRole.SUPER_ADMIN;
}

export function isPlatformAdmin(role: UserRole): boolean {
  return role === UserRole.PLATFORM_ADMIN || role === UserRole.SUPER_ADMIN;
}

/** Roles an actor with `actorRole` may assign inside an organization. Owners are only changed via ownership transfer. */
export function assignableOrgRoles(actorRole: OrganizationRole): OrganizationRole[] {
  if (actorRole === OrganizationRole.ORGANIZATION_OWNER) {
    return [OrganizationRole.ORGANIZATION_ADMIN, OrganizationRole.DEVELOPER, OrganizationRole.BILLING_MANAGER, OrganizationRole.CUSTOMER];
  }
  if (actorRole === OrganizationRole.ORGANIZATION_ADMIN) {
    return [OrganizationRole.DEVELOPER, OrganizationRole.BILLING_MANAGER, OrganizationRole.CUSTOMER];
  }
  return [];
}

export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  'databases:read': 'View database deployments and connection metadata',
  'databases:write': 'Create and modify database deployments',
  'databases:delete': 'Delete database deployments',
  'backups:read': 'View backups',
  'backups:write': 'Create and restore backups',
  'storage:read': 'View storage buckets and objects',
  'storage:write': 'Create buckets and manage objects',
  'billing:read': 'View subscription, invoices and payments',
  'billing:write': 'Change subscription and payment settings',
  'usage:read': 'View usage and spend',
  'api-keys:read': 'View API keys',
  'api-keys:write': 'Create and revoke API keys',
  'team:read': 'View organization members',
  'team:write': 'Invite, remove and re-role members',
  'org:write': 'Edit organization settings',
  'support:read': 'View support tickets',
  'support:write': 'Create and reply to support tickets',
  'providers:read': 'View available providers',
  'admin:read': 'Read administrative data',
  'admin:write': 'Modify administrative data',
  'admin:providers': 'Manage providers, regions and capacity',
  'admin:credentials': 'Write provider credentials (super admin only)',
  'admin:pricing': 'Manage plans and pricing',
  'admin:support': 'Work the support queue',
  'admin:super': 'Super-admin only operations',
};
