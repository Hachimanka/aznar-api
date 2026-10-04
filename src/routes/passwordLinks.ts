import { createHash, randomBytes } from 'node:crypto'
import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { rateLimit } from 'express-rate-limit'
import { and, eq, gt, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { auditLog, passwordResetTokens, users } from '../db/schema.js'
import { badRequest, handler, parse } from '../lib/http.js'
import { staffRoles } from '../lib/permissions.js'
import { sendMail } from '../services/mailer.js'

/**
 * APAY "Forgot password?" by email: a one-time link (30 min) lets HR choose a new password themselves.
 * Mounted at /auth/apay. (AZONE employees use the request queue at /auth/forgot-password instead.)
 */
export const passwordLinksRouter = Router()

const LINK_MINUTES = 30
const hash = (token: string) => createHash('sha256').update(token).digest('hex')

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many reset requests. Please wait a few minutes and try again.' },
  skip: () => process.env.NODE_ENV === 'test',
})

/** Always answers 204 the same way and sends the email in the background, so it never reveals whether an account exists. */
passwordLinksRouter.post(
  '/forgot-password',
  limiter,
  handler(async (req, res) => {
    const { email } = parse(z.object({ email: z.email().max(254) }), req.body)
    const [user] = await db()
      .select()
      .from(users)
      .where(and(eq(users.email, email.toLowerCase()), eq(users.active, true), inArray(users.role, staffRoles)))

    if (user) {
      const token = randomBytes(32).toString('base64url')
      await db().transaction(async (tx) => {
        // Only the newest link works
        await tx.delete(passwordResetTokens).where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)))
        await tx.insert(passwordResetTokens).values({ userId: user.id, tokenHash: hash(token), expiresAt: new Date(Date.now() + LINK_MINUTES * 60_000) })
      })
      const link = `${config.APAY_URL.replace(/\/$/, '')}/reset-password?token=${token}`
      void sendMail({
        to: user.email,
        subject: 'Reset your APAY password',
        text: `Hi ${user.name},\n\nSomeone (hopefully you) asked to reset your APAY password. Open this link within ${LINK_MINUTES} minutes to choose a new one:\n\n${link}\n\nIf you didn't ask for this, ignore this email — your password stays the same.\n\n— APAY · Aznar Payroll Platform`,
        html: `<p>Hi ${escapeHtml(user.name)},</p><p>Someone (hopefully you) asked to reset your APAY password. Open this link within ${LINK_MINUTES} minutes to choose a new one:</p><p><a href="${link}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#1557e0;color:#fff;text-decoration:none;font-weight:600">Choose a new password</a></p><p style="color:#6b7a99;font-size:13px">If you didn't ask for this, ignore this email — your password stays the same.</p><p style="color:#6b7a99;font-size:13px">— APAY · Aznar Payroll Platform</p>`,
      }).catch((e) => console.error('[mail] password reset email failed:', e instanceof Error ? e.message : e))
    }
    res.status(204).end()
  }),
)

export const passwordRules = z
  .string()
  .min(8, 'Use at least 8 characters')
  .max(200)
  .regex(/[A-Za-z]/, 'Include at least one letter')
  .regex(/\d/, 'Include at least one number')

passwordLinksRouter.post(
  '/reset-password',
  limiter,
  handler(async (req, res) => {
    const { token, password } = parse(z.object({ token: z.string().min(20).max(200), password: passwordRules }), req.body)
    const passwordHash = await bcrypt.hash(password, 10)
    await db().transaction(async (tx) => {
      const [row] = await tx
        .select({ id: passwordResetTokens.id, userId: passwordResetTokens.userId, email: users.email, name: users.name })
        .from(passwordResetTokens)
        .innerJoin(users, eq(users.id, passwordResetTokens.userId))
        .where(
          and(
            eq(passwordResetTokens.tokenHash, hash(token)),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, new Date()),
            eq(users.active, true),
          ),
        )
        .for('update')
      if (!row) throw badRequest('This reset link is invalid or has expired. Request a new one.')
      await tx.update(users).set({ passwordHash }).where(eq(users.id, row.userId))
      await tx.update(passwordResetTokens).set({ usedAt: new Date() }).where(eq(passwordResetTokens.id, row.id))
      await tx.insert(auditLog).values({ actor: row.name, actorId: row.userId, action: 'Reset password by email link', target: row.email })
    })
    res.status(204).end()
  }),
)

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}
