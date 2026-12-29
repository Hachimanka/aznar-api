import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { rateLimit } from '../lib/rateLimit.js'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { auditLog, employees, passwordResetRequests, users } from '../db/schema.js'
import { HttpError, forbidden, handler, parse } from '../lib/http.js'
import { canUseApay, permissionsOf, roleLabels, staffRoles, type StaffRole } from '../lib/permissions.js'
import { companiesOf } from '../lib/company.js'
import { loadCompanies } from '../services/companies.js'
import { loadRoleMatrix } from '../services/roles.js'
import { signToken } from '../middleware/auth.js'
import { getAvatar } from '../services/core.js'
import { azoneEmployee } from '../services/serializers.js'

export const authRouter = Router()

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many sign-in attempts. Please wait a few minutes and try again.' },
  skip: () => process.env.NODE_ENV === 'test',
})

const loginSchema = z.object({
  email: z.email().max(254),
  password: z.string().min(1).max(200),
  app: z.enum(['azone', 'apay']),
  // Older APAY builds sent a demo role; the API ignores it — the role always comes from the account
  role: z.string().optional(),
})

// Precomputed cost-10 bcrypt hash compared against when the email doesn't exist,
// so response time doesn't reveal valid accounts (static so Workers startup never invokes crypto RNG).
const DUMMY_HASH = '$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi'

authRouter.post(
  '/login',
  loginLimiter,
  handler(async (req) => {
    const { email, password, app } = parse(loginSchema, req.body)
    const [user] = await db()
      .select()
      .from(users)
      .where(and(eq(users.email, email.toLowerCase()), eq(users.active, true)))
    const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH)
    if (!user || !ok) throw new HttpError(401, 'Incorrect email or password')

    const touch = () => db().update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id))

    if (app === 'apay') {
      await Promise.all([loadCompanies(), loadRoleMatrix()])
      if (!staffRoles.includes(user.role as StaffRole) || !canUseApay(user.role)) throw forbidden('Your account has no access to APAY. Ask HR to grant it.')
      await touch()
      return {
        token: signToken({ userId: user.id, name: user.name, role: user.role, employeeId: user.employeeId ?? undefined, app, mustChangePassword: user.mustChangePassword }),
        // APAY shows only the "choose a new password" screen until this is cleared
        mustChangePassword: user.mustChangePassword,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          title: user.title || roleLabels[user.role as StaffRole],
          // What this account may do (the APAY menu and buttons follow it)
          permissions: permissionsOf(user.role),
          // Companies the account may open (the picker after sign-in)
          companies: companiesOf(user.role),
        },
      }
    }

    // AZONE: any account linked to an employee record
    const [employee] = user.employeeId ? await db().select().from(employees).where(eq(employees.id, user.employeeId)) : []
    if (!employee || employee.status === 'resigned') throw forbidden('Your account is not linked to an active employee record')
    await touch()
    return {
      token: signToken({
        userId: user.id,
        name: user.name,
        role: user.role,
        employeeId: employee.id,
        app,
        mustChangePassword: user.mustChangePassword,
      }),
      employee: azoneEmployee(employee, await getAvatar(employee.id)),
      // AZONE shows the "choose a new password" screen instead of the app until this is cleared
      mustChangePassword: user.mustChangePassword,
    }
  }),
)

/* ------------------------------ Forgot password ------------------------------ */

const forgotLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many reset requests. Please wait a few minutes and try again.' },
  skip: () => process.env.NODE_ENV === 'test',
})

/**
 * AZONE "Forgot password?": queues a request for HR, who issue a temporary password in APAY.
 * Always answers 204 the same way, so it never reveals whether an account exists for the email.
 */
authRouter.post(
  '/forgot-password',
  forgotLimiter,
  handler(async (req, res) => {
    const { email } = parse(z.object({ email: z.email().max(254) }), req.body)
    const [user] = await db()
      .select()
      .from(users)
      .where(and(eq(users.email, email.toLowerCase()), eq(users.active, true)))

    // Only employee-linked accounts use AZONE; one open request per person is enough for HR
    if (user?.employeeId) {
      const [open] = await db()
        .select({ id: passwordResetRequests.id })
        .from(passwordResetRequests)
        .where(and(eq(passwordResetRequests.userId, user.id), eq(passwordResetRequests.status, 'pending')))
      if (!open) {
        await db().insert(passwordResetRequests).values({ userId: user.id })
        await db().insert(auditLog).values({ actor: user.name, actorId: user.id, action: 'Requested a password reset', target: user.email })
      }
    }
    res.status(204).end()
  }),
)
