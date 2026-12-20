import { randomInt } from 'node:crypto'
import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '../db/index.js'
import { employees, passwordResetRequests, users } from '../db/schema.js'
import { forbidden, handler, notFound, uuid } from '../lib/http.js'
import { can, staffRoles, type StaffRole } from '../lib/permissions.js'
import { loadRoleMatrix } from '../services/roles.js'
import { auth, requireAuth, requirePermission } from '../middleware/auth.js'
import { audit } from '../services/core.js'

/**
 * APAY: HR's queue of AZONE "Forgot password?" requests. Mounted at /apay/password-resets with the
 * same HR-only guard as the rest of /apay. There's no email service, so HR issues a temporary
 * password here and gives it to the employee directly.
 */
export const passwordResetsRouter = Router()
passwordResetsRouter.use(
  requireAuth('apay'),
  (req, _res, next) => {
    if (auth(req).mustChangePassword) return next(forbidden('Please choose a new password first.'))
    loadRoleMatrix()
      .then(() => (staffRoles.includes(auth(req).role as StaffRole) && can(auth(req).role, 'employees.manage') ? next() : next(forbidden())))
      .catch(next)
  },
  requirePermission('employees.manage'),
)

// No look-alike characters (0/O, 1/l/I) since HR reads it out or writes it down
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'
export function temporaryPassword(length = 12) {
  return Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
}

passwordResetsRouter.get(
  '/',
  handler(async () => {
    const rows = await db()
      .select({
        id: passwordResetRequests.id,
        requestedAt: passwordResetRequests.createdAt,
        email: users.email,
        name: users.name,
        employeeNo: employees.employeeNo,
        department: employees.department,
      })
      .from(passwordResetRequests)
      .innerJoin(users, eq(users.id, passwordResetRequests.userId))
      .leftJoin(employees, eq(employees.id, users.employeeId))
      .where(eq(passwordResetRequests.status, 'pending'))
      .orderBy(asc(passwordResetRequests.createdAt))
    return rows.map((r) => ({ ...r, requestedAt: r.requestedAt.toISOString(), employeeNo: r.employeeNo ?? '', department: r.department ?? '' }))
  }),
)

async function pending(id: string) {
  const [row] = await db()
    .select({ id: passwordResetRequests.id, userId: passwordResetRequests.userId, email: users.email, role: users.role })
    .from(passwordResetRequests)
    .innerJoin(users, eq(users.id, passwordResetRequests.userId))
    .where(and(eq(passwordResetRequests.id, uuid(id, 'Reset request')), eq(passwordResetRequests.status, 'pending')))
  if (!row) throw notFound('Reset request')
  return row
}

/** Sets a new temporary password and returns it once; it is never stored or shown again. */
passwordResetsRouter.post(
  '/:id/resolve',
  handler(async (req) => {
    const request = await pending(req.params.id as string)
    // Otherwise anyone allowed to manage employees could take over an HR / payroll account through its reset
    if (request.role !== 'employee' && auth(req).role !== 'hr') throw forbidden('Only HR can reset the password of an APAY staff account')
    const password = temporaryPassword()
    const passwordHash = await bcrypt.hash(password, 10)
    await db().transaction(async (tx) => {
      // The person must replace it with their own on next AZONE sign-in
      await tx.update(users).set({ passwordHash, mustChangePassword: true }).where(eq(users.id, request.userId))
      await tx
        .update(passwordResetRequests)
        .set({ status: 'resolved', resolvedAt: new Date(), resolvedById: auth(req).userId })
        .where(eq(passwordResetRequests.id, request.id))
      await audit(req, 'Issued a temporary password', request.email, tx)
    })
    return { email: request.email, temporaryPassword: password }
  }),
)

/** For requests HR decides not to act on (e.g. the employee remembered their password). */
passwordResetsRouter.post(
  '/:id/dismiss',
  handler(async (req, res) => {
    const request = await pending(req.params.id as string)
    await db()
      .update(passwordResetRequests)
      .set({ status: 'dismissed', resolvedAt: new Date(), resolvedById: auth(req).userId })
      .where(eq(passwordResetRequests.id, request.id))
    await audit(req, 'Dismissed a password reset request', request.email)
    res.status(204).end()
  }),
)
