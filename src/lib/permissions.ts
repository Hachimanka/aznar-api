/** Mirrors apay/src/lib/permissions.ts — the API is the authority, the UI only hides buttons. */
import { getActiveCompanies } from '../services/companies.js'

/** Account roles stored in the users table. */
export type StaffRole = 'hr' | 'payroll_admin' | 'finance' | 'management'
export type Role = StaffRole | 'employee'

/** Every staff role. A role can only sign in to APAY once it has at least one permission (HR always has all). */
export const staffRoles: StaffRole[] = ['hr', 'payroll_admin', 'finance', 'management']

export type BasePermission =
  | 'employees.manage'
  | 'attendance.manage'
  | 'payroll.process'
  | 'payroll.approve'
  | 'payroll.release'
  | 'adjustments.manage'
  | 'overtime.decide'
  | 'reports.view'
  | 'announcements.manage'
  | 'trainees.view'
  | 'trainees.manage'
  | 'settings.manage'

export type CompanyPermission = `company.${string}`
export type Permission = BasePermission | CompanyPermission

export const basePermissions: BasePermission[] = [
  'employees.manage',
  'attendance.manage',
  'payroll.process',
  'payroll.approve',
  'payroll.release',
  'adjustments.manage',
  'overtime.decide',
  'reports.view',
  'announcements.manage',
  'trainees.view',
  'trainees.manage',
  'settings.manage',
]

export const basePermissionLabels: Record<BasePermission, string> = {
  'employees.manage': 'Manage employees & applicants',
  'attendance.manage': 'Manage attendance',
  'payroll.process': 'Compute payroll',
  'payroll.approve': 'Approve payroll',
  'payroll.release': 'Release payroll',
  'adjustments.manage': 'Manage allowances & deductions',
  'overtime.decide': 'Approve overtime & filings',
  'reports.view': 'View reports',
  'announcements.manage': 'Post announcements',
  'trainees.view': 'View trainees & their attendance',
  'trainees.manage': 'Manage trainees & their attendance',
  'settings.manage': 'Change settings',
}

export const companyPermissionOf = (code: string): CompanyPermission => `company.${code.trim().toLowerCase()}`

/** Dynamic list of all current permissions (base feature rights + one right per active company). */
export function getAllPermissions(): Permission[] {
  return [...basePermissions, ...getActiveCompanies().map((c) => companyPermissionOf(c.code))]
}

/** Dynamic permission labels map (including any dynamically added companies). */
export function getPermissionLabels(): Record<string, string> {
  const labels: Record<string, string> = { ...basePermissionLabels }
  for (const c of getActiveCompanies()) {
    labels[companyPermissionOf(c.code)] = `Open ${c.name} (${c.code})`
  }
  return labels
}

/** Backward-compatible static snapshot export for callers that only need base + default permissions. */
export const allPermissions: Permission[] = [
  ...basePermissions,
  'company.asc',
  'company.ebasco',
  'company.tsti',
]

export const isValidPermission = (p: unknown): p is Permission => {
  if (typeof p !== 'string') return false
  if ((basePermissions as readonly string[]).includes(p)) return true
  if (p.startsWith('company.')) {
    const code = p.slice('company.'.length).toUpperCase()
    return getActiveCompanies().some((c) => c.code === code)
  }
  return false
}

export type RoleMatrix = Record<Exclude<StaffRole, 'hr'>, Permission[]>

/**
 * Access rights (checklist #85). HR always has every permission (so nobody can lock HR out); the other roles get what
 * HR grants in Settings → Access rights. They start with none, which keeps APAY HR-only until HR decides otherwise.
 */
export const defaultRoleMatrix: RoleMatrix = { payroll_admin: [], finance: [], management: [] }

let matrix: RoleMatrix = defaultRoleMatrix

/** Replace the cached matrix (loaded from settings — see services/roles.ts) */
export function setRoleMatrix(m: Partial<RoleMatrix>) {
  // Keep valid base permissions and any `company.*` entries (so loading roles before companies never drops a dynamic company)
  const keep = (p: unknown): p is Permission =>
    typeof p === 'string' && ((basePermissions as readonly string[]).includes(p) || /^company\.[a-z0-9_-]{2,16}$/.test(p))
  const clean = (list: unknown) => (Array.isArray(list) ? list.filter(keep) : [])
  matrix = { payroll_admin: clean(m.payroll_admin), finance: clean(m.finance), management: clean(m.management) }
}

export const roleMatrix = () => matrix

export function permissionsOf(role: Role | undefined): Permission[] {
  if (!role || role === 'employee') return []
  return role === 'hr' ? getAllPermissions() : (matrix[role] ?? [])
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

/** Can this role use APAY at all? It needs at least one active company to open and something to do there. */
export const canUseApay = (role: Role | undefined) => {
  const list = permissionsOf(role)
  const activePerms = new Set(getActiveCompanies().map((c) => companyPermissionOf(c.code)))
  return list.some((p) => activePerms.has(p as CompanyPermission)) && list.some((p) => !p.startsWith('company.'))
}
