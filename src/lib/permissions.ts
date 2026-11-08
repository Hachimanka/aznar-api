/** Mirrors apay/src/lib/permissions.ts — the API is the authority, the UI only hides buttons. */

/** Account roles stored in the users table. */
export type StaffRole = 'hr' | 'payroll_admin' | 'finance' | 'management'
export type Role = StaffRole | 'employee'

/** Every staff role. A role can only sign in to APAY once it has at least one permission (HR always has all). */
export const staffRoles: StaffRole[] = ['hr', 'payroll_admin', 'finance', 'management']

export type Permission =
  | 'employees.manage'
  | 'attendance.manage'
  | 'payroll.process'
  | 'payroll.approve'
  | 'payroll.release'
  | 'adjustments.manage'
  | 'overtime.decide'
  | 'reports.view'
  | 'announcements.manage'
  | 'settings.manage'

export const allPermissions: Permission[] = [
  'employees.manage',
  'attendance.manage',
  'payroll.process',
  'payroll.approve',
  'payroll.release',
  'adjustments.manage',
  'overtime.decide',
  'reports.view',
  'announcements.manage',
  'settings.manage',
]

export type RoleMatrix = Record<Exclude<StaffRole, 'hr'>, Permission[]>

/**
 * Access rights (checklist #85). HR always has every permission (so nobody can lock HR out); the other roles get what
 * HR grants in Settings → Access rights. They start with none, which keeps APAY HR-only until HR decides otherwise.
 */
export const defaultRoleMatrix: RoleMatrix = { payroll_admin: [], finance: [], management: [] }

let matrix: RoleMatrix = defaultRoleMatrix

/** Replace the cached matrix (loaded from settings — see services/roles.ts) */
export function setRoleMatrix(m: Partial<RoleMatrix>) {
  const clean = (list: unknown) => (Array.isArray(list) ? (list.filter((p) => allPermissions.includes(p as Permission)) as Permission[]) : [])
  matrix = { payroll_admin: clean(m.payroll_admin), finance: clean(m.finance), management: clean(m.management) }
}

export const roleMatrix = () => matrix

export function permissionsOf(role: Role | undefined): Permission[] {
  if (!role || role === 'employee') return []
  return role === 'hr' ? allPermissions : (matrix[role] ?? [])
}

/** For callers that read it like the old constant */
export const rolePermissions = new Proxy({} as Record<StaffRole, Permission[]>, { get: (_t, role) => permissionsOf(role as Role) })

export const roleLabels: Record<StaffRole, string> = {
  payroll_admin: 'Payroll Admin',
  hr: 'HR',
  finance: 'Finance',
  management: 'Management',
}

export function can(role: Role | undefined, permission: Permission) {
  return permissionsOf(role).includes(permission)
}

/** Can this role use APAY at all? */
export const canUseApay = (role: Role | undefined) => permissionsOf(role).length > 0
