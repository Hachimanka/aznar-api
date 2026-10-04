import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { and, desc, eq, gte, inArray, lt, lte, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import {
  announcements,
  auditLog,
  attendance,
  employeeAvatars,
  employeeRequests,
  employees,
  leaves,
  notifications,
  payrollLines,
  payrollPeriods,
  users,
} from '../db/schema.js'
import { badRequest, conflict, forbidden, handler, isoDay, notFound, parse, uuid } from '../lib/http.js'
import { eachDay, isWeekend, lastDayOfMonth, manilaDate } from '../lib/dates.js'
import { auth, employeeIdOf, requireAuth, signToken } from '../middleware/auth.js'
import { employeeDays } from '../services/attendance.js'
import { getAvatar, getHolidays, getSetting, type CompanyInfo } from '../services/core.js'
import { azoneAnnouncement, azoneDay, azoneEmployee, azoneLeave, azoneNotification, azonePayslip, azoneRequest } from '../services/serializers.js'

/** Employee self-service. Every route acts only on the signed-in employee's own data. */
export const azoneRouter = Router()
azoneRouter.use(requireAuth('azone'))

/** POST here is the only thing a session signed in with an HR-issued password may do. */
const CHANGE_PASSWORD_PATH = '/me/password'

// Server-side gate for the forced change: the app can't be used (even by calling the API directly) until it's done
azoneRouter.use((req, _res, next) =>
  req.auth?.mustChangePassword && !(req.method === 'POST' && req.path === CHANGE_PASSWORD_PATH)
    ? next(forbidden('Please choose a new password first.'))
    : next(),
)

/** Same rules the AZONE form shows: at least 8 characters with a letter and a number. */
export const newPasswordSchema = z
  .string()
  .min(8, 'Use at least 8 characters')
  .max(200)
  .regex(/[A-Za-z]/, 'Include at least one letter')
  .regex(/\d/, 'Include at least one number')

azoneRouter.post(
  CHANGE_PASSWORD_PATH,
  handler(async (req) => {
    const { currentPassword, newPassword } = parse(
      z.object({ currentPassword: z.string().min(1).max(200), newPassword: newPasswordSchema }),
      req.body,
    )
    const ctx = auth(req)
    const [user] = await db().select().from(users).where(eq(users.id, ctx.userId))
    if (!user || !user.active) throw notFound('Account')
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) throw badRequest('Your current password is incorrect')
    if (await bcrypt.compare(newPassword, user.passwordHash)) throw badRequest('Choose a password different from your current one')

    await db()
      .update(users)
      .set({ passwordHash: await bcrypt.hash(newPassword, 10), mustChangePassword: false })
      .where(eq(users.id, user.id))
    await db().insert(auditLog).values({ actor: user.name, actorId: user.id, action: 'Changed their AZONE password', target: user.email })

    // Fresh token without the "must change" mark, so the rest of the app opens up immediately
    const employee = await me(employeeIdOf(req))
    return {
      token: signToken({ userId: user.id, name: user.name, role: user.role, employeeId: employee.id, app: 'azone' }),
      employee: azoneEmployee(employee, await getAvatar(employee.id)),
      mustChangePassword: false,
    }
  }),
)

async function me(employeeId: string) {
  const [e] = await db().select().from(employees).where(eq(employees.id, employeeId))
  if (!e) throw notFound('Employee')
  return e
}

/* --------------------------------- Profile --------------------------------- */

azoneRouter.get(
  '/me',
  handler(async (req) => azoneEmployee(await me(employeeIdOf(req)), await getAvatar(employeeIdOf(req)))),
)

const contactSchema = z.object({
  phone: z.string().trim().min(7).max(30),
  address: z.string().trim().min(5).max(300),
  emergencyContact: z.object({
    name: z.string().trim().min(2).max(100),
    relation: z.string().trim().min(2).max(50),
    phone: z.string().trim().min(7).max(30),
  }),
})

azoneRouter.patch(
  '/me/contact',
  handler(async (req) => {
    const input = parse(contactSchema, req.body)
    const [e] = await db()
      .update(employees)
      .set({
        phone: input.phone,
        address: input.address,
        emergencyName: input.emergencyContact.name,
        emergencyRelation: input.emergencyContact.relation,
        emergencyPhone: input.emergencyContact.phone,
      })
      .where(eq(employees.id, employeeIdOf(req)))
      .returning()
    if (!e) throw notFound('Employee')
    return azoneEmployee(e, await getAvatar(e.id))
  }),
)

/** AZONE crops and resizes to 256px before upload; the cap keeps the request under the 100kb JSON body limit. */
const MAX_AVATAR_CHARS = 90_000
const avatarSchema = z.object({
  dataUrl: z
    .string()
    .max(MAX_AVATAR_CHARS, 'Image is too large')
    .regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/, 'Must be a JPEG, PNG or WebP image'),
})

/** Check the bytes really are the claimed image type (the data URL prefix alone is just a label). */
function isRealImage(dataUrl: string) {
  const [, type, b64] = /^data:image\/(\w+);base64,(.*)$/.exec(dataUrl) ?? []
  const head = Buffer.from(b64?.slice(0, 24) ?? '', 'base64')
  if (type === 'jpeg') return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
  if (type === 'png') return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  if (type === 'webp') return head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP'
  return false
}

azoneRouter.put(
  '/me/avatar',
  handler(async (req) => {
    const { dataUrl } = parse(avatarSchema, req.body)
    if (!isRealImage(dataUrl)) throw badRequest('Must be a JPEG, PNG or WebP image')
    const employeeId = employeeIdOf(req)
    await db()
      .insert(employeeAvatars)
      .values({ employeeId, dataUrl })
      .onConflictDoUpdate({ target: employeeAvatars.employeeId, set: { dataUrl, updatedAt: new Date() } })
    return azoneEmployee(await me(employeeId), dataUrl)
  }),
)

azoneRouter.delete(
  '/me/avatar',
  handler(async (req) => {
    const employeeId = employeeIdOf(req)
    await db().delete(employeeAvatars).where(eq(employeeAvatars.employeeId, employeeId))
    return azoneEmployee(await me(employeeId), null)
  }),
)

/* --------------------------------- Payslips --------------------------------- */

azoneRouter.get(
  '/payslips',
  handler(async (req) => {
    const rows = await db()
      .select({ line: payrollLines, period: payrollPeriods })
      .from(payrollLines)
      .innerJoin(payrollPeriods, eq(payrollLines.periodId, payrollPeriods.id))
      .where(and(eq(payrollLines.employeeId, employeeIdOf(req)), eq(payrollPeriods.status, 'released')))
      .orderBy(desc(payrollPeriods.endDate))
    return rows.map((r) => azonePayslip(r.line, r.period))
  }),
)

azoneRouter.get(
  '/payslips/:id',
  handler(async (req) => {
    const [row] = await db()
      .select({ line: payrollLines, period: payrollPeriods })
      .from(payrollLines)
      .innerJoin(payrollPeriods, eq(payrollLines.periodId, payrollPeriods.id))
      .where(
        and(
          eq(payrollLines.id, uuid(req.params.id, 'Payslip')),
          eq(payrollLines.employeeId, employeeIdOf(req)),
          eq(payrollPeriods.status, 'released'),
        ),
      )
    if (!row) throw notFound('Payslip')
    return azonePayslip(row.line, row.period)
  }),
)

/* -------------------------------- Attendance -------------------------------- */

azoneRouter.get(
  '/attendance/today',
  handler(async (req) => {
    const today = manilaDate()
    const [day] = await employeeDays(employeeIdOf(req), today, today)
    return azoneDay(day)
  }),
)

const punchOrder = ['timeIn', 'breakOut', 'breakIn', 'timeOut'] as const

azoneRouter.post(
  '/attendance/punch',
  handler(async (req) => {
    const { kind } = parse(z.object({ kind: z.enum(punchOrder) }), req.body)
    const employeeId = employeeIdOf(req)
    const today = manilaDate()
    await db().transaction(async (tx) => {
      await tx.insert(attendance).values({ employeeId, date: today, source: 'azone' }).onConflictDoNothing()
      const [record] = await tx
        .select()
        .from(attendance)
        .where(and(eq(attendance.employeeId, employeeId), eq(attendance.date, today)))
        .for('update')
      // Punches must happen in order: time in → break out → break in → time out
      const next = punchOrder.find((k) => !record[k])
      if (next !== kind) throw conflict(next ? `Next punch should be ${next}` : 'You have already timed out today')
      await tx
        .update(attendance)
        .set({ [kind]: new Date() })
        .where(eq(attendance.id, record.id))
    })
    const [day] = await employeeDays(employeeId, today, today)
    return azoneDay(day)
  }),
)

azoneRouter.get(
  '/attendance',
  handler(async (req) => {
    const { month } = parse(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }), req.query)
    const [y, m] = month.split('-').map(Number)
    const days = await employeeDays(employeeIdOf(req), `${month}-01`, `${month}-${String(lastDayOfMonth(y, m)).padStart(2, '0')}`)
    return days.map(azoneDay)
  }),
)

azoneRouter.get(
  '/attendance/summary',
  handler(async (req) => {
    const today = manilaDate()
    const month = today.slice(0, 7)
    const [y, m] = month.split('-').map(Number)
    const holidays = await getHolidays()
    const end = `${month}-${String(lastDayOfMonth(y, m)).padStart(2, '0')}`
    const days = await employeeDays(employeeIdOf(req), `${month}-01`, today)
    return {
      presentDays: days.filter((d) => d.status === 'present' || d.status === 'late').length,
      workingDays: eachDay(`${month}-01`, end).filter((d) => !isWeekend(d) && !holidays.has(d)).length,
      lateCount: days.filter((d) => d.status === 'late').length,
      // Today isn't an absence yet
      absences: days.filter((d) => d.status === 'absent' && d.date < today).length,
    }
  }),
)

/* ---------------------------------- Leaves ---------------------------------- */

const leaveLabels = { vacation: 'Vacation Leave', sick: 'Sick Leave', emergency: 'Emergency Leave', birthday: 'Birthday Leave' } as const
type PaidLeave = keyof typeof leaveLabels

async function leaveBalances(employeeId: string) {
  const e = await me(employeeId)
  const credits: Record<PaidLeave, number> = {
    vacation: e.vacationCredits,
    sick: e.sickCredits,
    emergency: e.emergencyCredits,
    birthday: e.birthdayCredits,
  }
  const year = manilaDate().slice(0, 4)
  const taken = await db()
    .select()
    .from(leaves)
    .where(and(eq(leaves.employeeId, employeeId), inArray(leaves.status, ['approved', 'pending']), gte(leaves.startDate, `${year}-01-01`)))
  return (Object.keys(leaveLabels) as PaidLeave[]).map((type) => {
    const total = credits[type]
    const days = (status: string) => taken.filter((l) => l.type === type && l.status === status).reduce((s, l) => s + l.days, 0)
    const used = days('approved')
    return { type, label: leaveLabels[type], total, used, available: Math.max(0, total - used - days('pending')) }
  })
}

azoneRouter.get(
  '/leaves/balances',
  handler((req) => leaveBalances(employeeIdOf(req))),
)

azoneRouter.get(
  '/leaves',
  handler(async (req) =>
    (
      await db()
        .select()
        .from(leaves)
        .where(eq(leaves.employeeId, employeeIdOf(req)))
        .orderBy(desc(leaves.createdAt))
    ).map(azoneLeave),
  ),
)

const leaveSchema = z
  .object({
    type: z.enum(['vacation', 'sick', 'emergency', 'birthday']),
    startDate: isoDay,
    endDate: isoDay,
    reason: z.string().trim().min(3).max(500),
  })
  .refine((v) => v.endDate >= v.startDate, { message: 'End date must be on or after the start date', path: ['endDate'] })

azoneRouter.post(
  '/leaves',
  handler(async (req, res) => {
    const input = parse(leaveSchema, req.body)
    const employeeId = employeeIdOf(req)
    const holidays = await getHolidays()
    const days = eachDay(input.startDate, input.endDate).filter((d) => !isWeekend(d) && !holidays.has(d)).length
    if (days === 0) throw badRequest('The selected dates are all rest days or holidays')

    const balance = (await leaveBalances(employeeId)).find((b) => b.type === input.type)!
    if (days > balance.available) throw badRequest(`Not enough ${balance.label.toLowerCase()} credits (${balance.available} left)`)

    const [overlap] = await db()
      .select({ id: leaves.id })
      .from(leaves)
      .where(
        and(
          eq(leaves.employeeId, employeeId),
          ne(leaves.status, 'rejected'),
          lte(leaves.startDate, input.endDate),
          gte(leaves.endDate, input.startDate),
        ),
      )
      .limit(1)
    if (overlap) throw conflict('You already have a leave filed on these dates')

    const [leave] = await db()
      .insert(leaves)
      .values({ employeeId, type: input.type, startDate: input.startDate, endDate: input.endDate, days, reason: input.reason, paid: true })
      .returning()
    res.status(201)
    return azoneLeave(leave)
  }),
)

/* --------------------------------- Requests --------------------------------- */

/** Request types employees can file. Reimbursement was retired; old ones still show in the list. */
const requestTitles = {
  coe: 'Certificate of Employment',
  schedule_change: 'Schedule Change',
  overtime: 'Overtime Request',
  maternity_leave: 'Maternity Leave',
  paternity_leave: 'Paternity Leave',
  solo_parent_leave: 'Solo Parent Leave',
  study_leave: 'Study Leave',
  other: 'Other Request',
} as const
const requestKinds = Object.keys(requestTitles) as [keyof typeof requestTitles, ...(keyof typeof requestTitles)[]]

azoneRouter.get(
  '/requests',
  handler(async (req) =>
    (
      await db()
        .select()
        .from(employeeRequests)
        .where(eq(employeeRequests.employeeId, employeeIdOf(req)))
        .orderBy(desc(employeeRequests.createdAt))
    ).map(azoneRequest),
  ),
)

azoneRouter.post(
  '/requests',
  handler(async (req, res) => {
    const input = parse(z.object({ kind: z.enum(requestKinds), details: z.string().trim().min(5).max(1000) }), req.body)
    const [r] = await db()
      .insert(employeeRequests)
      .values({ employeeId: employeeIdOf(req), kind: input.kind, title: requestTitles[input.kind], details: input.details })
      .returning()
    res.status(201)
    return azoneRequest(r)
  }),
)

/* ------------------------------- Announcements ------------------------------- */

async function visibleTo(employeeId: string) {
  const e = await me(employeeId)
  return and(eq(announcements.status, 'published'), or(eq(announcements.audience, 'all'), eq(announcements.audience, e.department)))
}

azoneRouter.get(
  '/announcements',
  handler(async (req) => {
    const list = await db()
      .select()
      .from(announcements)
      .where(await visibleTo(employeeIdOf(req)))
      .orderBy(desc(announcements.pinned), desc(announcements.publishedAt))
      .limit(50)
    return list.map(azoneAnnouncement)
  }),
)

azoneRouter.get(
  '/announcements/:id',
  handler(async (req) => {
    const [a] = await db()
      .select()
      .from(announcements)
      .where(and(eq(announcements.id, uuid(req.params.id, 'Announcement')), await visibleTo(employeeIdOf(req))))
    if (!a) throw notFound('Announcement')
    return azoneAnnouncement(a)
  }),
)

/* ------------------------------- Notifications ------------------------------- */

/** Notifications are kept for this many days, then deleted. */
export const NOTIFICATION_RETENTION_DAYS = 30

azoneRouter.get(
  '/notifications',
  handler(async (req) => {
    const mine = eq(notifications.employeeId, employeeIdOf(req))
    // Purge on read: expired notifications are deleted the next time the employee loads them,
    // so the bell never shows anything older than the retention window. Uses notifications_employee_idx.
    await db()
      .delete(notifications)
      .where(and(mine, lt(notifications.createdAt, sql`now() - make_interval(days => ${NOTIFICATION_RETENTION_DAYS})`)))
    return (await db().select().from(notifications).where(mine).orderBy(desc(notifications.createdAt)).limit(50)).map(azoneNotification)
  }),
)

azoneRouter.post(
  '/notifications/read',
  handler(async (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.string()).max(100).optional() }), req.body ?? {})
    const mine = eq(notifications.employeeId, employeeIdOf(req))
    await db()
      .update(notifications)
      .set({ read: true })
      .where(
        ids
          ? and(
              mine,
              inArray(
                notifications.id,
                ids.map((i) => uuid(i, 'Notification')),
              ),
            )
          : mine,
      )
    res.status(204).end()
  }),
)

/* ---------------------------------- Company ---------------------------------- */

azoneRouter.get(
  '/company',
  handler(async () => {
    const company = await getSetting<CompanyInfo | null>('company', null)
    if (!company) throw notFound('Company information')
    const today = manilaDate()
    return { ...company, holidays: company.holidays.filter((h) => h.date >= today) }
  }),
)
