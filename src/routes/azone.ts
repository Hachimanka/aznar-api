import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import {
  announcementComments,
  announcements,
  auditLog,
  attendance,
  employeeAvatars,
  employeeRequests,
  holidays,
  employees,
  leaves,
  notifications,
  payrollLines,
  payrollPeriods,
  users,
  type GeoPoint,
} from '../db/schema.js'
import { HttpError, badRequest, conflict, forbidden, handler, isoDay, notFound, parse, uuid } from '../lib/http.js'
import { eachDay, lastDayOfMonth, manilaDate } from '../lib/dates.js'
import { auth, employeeIdOf, requireAuth, signToken } from '../middleware/auth.js'
import { employeeDays, employeeMonthlyAttendance } from '../services/attendance.js'
import { employeeShifts, isWorkday } from '../services/schedule.js'
import { assertDatesOpen, assertEmployed, isFilingKind, parseFiling, structuredKinds } from '../services/filings.js'
import { loansOf } from '../services/loans.js'
import { leaveBalances } from '../services/leaveBalances.js'
import { getAvatar, getHolidays, getSetting, type CompanyInfo } from '../services/core.js'
import { getGeofence, getPrivacy, personalDataExport, tagLocation } from '../services/platform.js'
import { answerInquiry, inquiryAiEnabled } from '../services/inquiry.js'
import { rateLimit } from '../lib/rateLimit.js'
import { azoneAnnouncement, azoneDay, azoneEmployee, azoneLeave, azoneNotification, azonePayslip, azoneRequest } from '../services/serializers.js'

/** Employee self-service. Every route acts only on the signed-in employee's own data. */
export const azoneRouter = Router()
azoneRouter.use(requireAuth('azone'))

/**
 * Checked on every request, not just at sign-in: once HR marks the employee resigned (or deactivates the account),
 * any AZONE session still open stops working immediately. 401 makes the app sign out.
 */
azoneRouter.use((req, _res, next) => {
  const { userId, employeeId } = auth(req)
  if (!employeeId) return next(new HttpError(401, 'Your account is not linked to an active employee record'))
  db()
    .select({ active: users.active, status: employees.status })
    .from(users)
    .innerJoin(employees, eq(employees.id, employeeId))
    .where(eq(users.id, userId))
    .then(([row]) => next(row?.active && row.status !== 'resigned' ? undefined : new HttpError(401, 'Your AZONE access has ended. Contact HR if this is a mistake.')))
    .catch(next)
})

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

const geoInput = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100000) })

azoneRouter.post(
  '/attendance/punch',
  handler(async (req) => {
    const { kind, geo } = parse(z.object({ kind: z.enum(punchOrder), geo: geoInput.nullish() }), req.body)
    const employeeId = employeeIdOf(req)
    const today = manilaDate()
    // Geo-tagging (checklist #88): HR decides in APAY whether location is ignored, recorded or required
    const fence = await getGeofence()
    let tag: GeoPoint | undefined
    if (fence.mode !== 'off' && geo) tag = tagLocation(geo, fence.sites)
    if (fence.mode === 'enforce') {
      if (!tag) throw badRequest('Turn on location for AZONE to punch in or out')
      if (tag.outside) throw forbidden(`You’re ${tag.distance!.toLocaleString('en-PH')} m from ${tag.site} — punch in at an allowed site`)
    }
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
        .set({ [kind]: new Date(), ...(tag ? { geo: { ...(record.geo ?? {}), [kind]: tag } } : {}) })
        .where(eq(attendance.id, record.id))
    })
    const [day] = await employeeDays(employeeId, today, today)
    return { ...azoneDay(day), geo: tag ?? null }
  }),
)

/** The location rule the phone should follow before punching */
azoneRouter.get(
  '/attendance/geofence',
  handler(async () => {
    const f = await getGeofence()
    return { mode: f.mode, sites: f.sites.map((s) => ({ name: s.name, lat: s.lat, lng: s.lng, radius: s.radius })) }
  }),
)

/* ------------------------------- AI inquiry (#81) ------------------------------- */

// Each question can call the Claude API: keep one employee from running up the bill
const inquiryLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 30, keyGenerator: (req) => req.auth?.userId ?? 'anon', standardHeaders: 'draft-8', legacyHeaders: false, message: { message: 'Too many questions — try again in a while' } })

azoneRouter.get(
  '/inquiry',
  handler(async () => ({ ai: inquiryAiEnabled() })),
)

azoneRouter.post(
  '/inquiry',
  inquiryLimiter,
  handler(async (req) => {
    const { question, history } = parse(
      z.object({
        question: z.string().trim().min(2).max(1000),
        history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) })).max(12).default([]),
      }),
      req.body,
    )
    return answerInquiry(employeeIdOf(req), question, history)
  }),
)

/* ------------------------------- Data privacy ------------------------------- */

azoneRouter.get(
  '/privacy',
  handler(async (req) => {
    const [p, e] = await Promise.all([getPrivacy(), me(employeeIdOf(req))])
    return {
      version: p.noticeVersion,
      notice: p.notice,
      consentAt: e.privacyConsentAt?.toISOString() ?? null,
      consentVersion: e.privacyConsentVersion || null,
      /** False = show the notice and ask them to acknowledge it */
      current: e.privacyConsentVersion === p.noticeVersion,
    }
  }),
)

azoneRouter.post(
  '/privacy/consent',
  handler(async (req) => {
    const { version } = parse(z.object({ version: z.string().min(1).max(30) }), req.body)
    const p = await getPrivacy()
    if (version !== p.noticeVersion) throw conflict('The privacy notice was updated — please read the new version')
    const at = new Date()
    const [e] = await db()
      .update(employees)
      .set({ privacyConsentAt: at, privacyConsentVersion: version })
      .where(eq(employees.id, employeeIdOf(req)))
      .returning()
    await db().insert(auditLog).values({ actor: `${e.firstName} ${e.lastName}`, actorId: auth(req).userId, action: 'Acknowledged the privacy notice', target: `version ${version}` })
    return { version, consentAt: at.toISOString(), current: true }
  }),
)

/** Right of access (Data Privacy Act): the employee downloads everything held about them */
azoneRouter.get(
  '/privacy/export',
  handler(async (req) => {
    const data = await personalDataExport(employeeIdOf(req))
    if (!data) throw notFound('Employee')
    await db().insert(auditLog).values({ actor: data.subject.name, actorId: auth(req).userId, action: 'Downloaded their personal data', target: data.subject.employeeNo })
    return data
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

/** Full 1-month attendance calendar & DTR breakdown for the signed-in employee (never includes salary). */
azoneRouter.get(
  '/attendance/calendar',
  handler(async (req) => {
    const { month } = parse(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }), req.query)
    const targetMonth = month ?? manilaDate().slice(0, 7)
    const data = await employeeMonthlyAttendance(employeeIdOf(req), targetMonth, { includeSalary: false })
    if (!data) throw notFound('Employee')
    return data
  }),
)

azoneRouter.get(
  '/attendance/summary',
  handler(async (req) => {
    const today = manilaDate()
    const month = today.slice(0, 7)
    const [y, m] = month.split('-').map(Number)
    const employeeId = employeeIdOf(req)
    const [calendar, shift] = await Promise.all([getHolidays(), employeeShifts([employeeId]).then((s) => s.get(employeeId)!)])
    const end = `${month}-${String(lastDayOfMonth(y, m)).padStart(2, '0')}`
    const days = await employeeDays(employeeId, `${month}-01`, today)
    return {
      presentDays: days.filter((d) => d.status === 'present' || d.status === 'late').length,
      workingDays: eachDay(`${month}-01`, end).filter((d) => isWorkday(d, shift, calendar)).length,
      lateCount: days.filter((d) => d.status === 'late').length,
      // Today isn't an absence yet
      absences: days.filter((d) => d.status === 'absent' && d.date < today).length,
    }
  }),
)

/* ---------------------------------- Leaves ---------------------------------- */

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
    const [calendar, shift] = await Promise.all([getHolidays(), employeeShifts([employeeId]).then((m) => m.get(employeeId)!)])
    const days = eachDay(input.startDate, input.endDate).filter((d) => isWorkday(d, shift, calendar)).length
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
  // Time filings: structured `data` (services/filings.ts); `details` is the reason
  dtr_discrepancy: 'DTR Discrepancy',
  no_dtr: 'No DTR',
  undertime: 'Undertime',
  official_business: 'Official Business',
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
    const input = parse(z.object({ kind: z.enum(requestKinds), details: z.string().trim().min(5).max(1000), data: z.unknown().optional() }), req.body)
    const employeeId = employeeIdOf(req)
    // Time filings carry structured data (required, except overtime where older app versions send text only)
    const structured = isFilingKind(input.kind) && (structuredKinds.includes(input.kind) || input.data !== undefined)
    if (isFilingKind(input.kind) && structuredKinds.includes(input.kind) && input.data === undefined) throw badRequest('data: Required for this kind of filing')
    const filing = structured && isFilingKind(input.kind) ? parseFiling(input.kind, input.data) : null
    const r = await db().transaction(async (tx) => {
      if (filing) {
        await assertEmployed(employeeId, filing.startDate, tx)
        await assertDatesOpen(employeeId, filing.startDate, filing.endDate, tx)
      }
      const [created] = await tx
        .insert(employeeRequests)
        .values({
          employeeId,
          kind: input.kind,
          title: requestTitles[input.kind],
          details: input.details,
          ...(filing ? { data: filing.data, startDate: filing.startDate, endDate: filing.endDate } : {}),
        })
        .returning()
      return created
    })
    res.status(201)
    return azoneRequest(r)
  }),
)

/* ----------------------------------- Loans ----------------------------------- */

/** The employee's own loans with the payments made from released payslips (checklist #78). */
azoneRouter.get(
  '/loans',
  handler(async (req) => loansOf(employeeIdOf(req))),
)

/* ------------------------------- Announcements ------------------------------- */

async function visibleTo(employeeId: string) {
  const e = await me(employeeId)
  const today = manilaDate()
  return and(
    eq(announcements.status, 'published'),
    // Their own company's announcements and the ones posted to every company
    or(isNull(announcements.company), eq(announcements.company, e.company)),
    or(eq(announcements.audience, 'all'), eq(announcements.audience, e.department)),
    or(isNull(announcements.displayUntil), gte(announcements.displayUntil, today)),
  )
}

async function commentCountsFor(ids: string[]) {
  const map = new Map<string, number>()
  if (!ids.length) return map
  const rows = await db()
    .select({ announcementId: announcementComments.announcementId, n: sql<number>`count(*)::int` })
    .from(announcementComments)
    .where(inArray(announcementComments.announcementId, ids))
    .groupBy(announcementComments.announcementId)
  for (const r of rows) map.set(r.announcementId, r.n)
  return map
}

const commentSchema = z.object({
  body: z.string().trim().min(1, 'Write a comment').max(1000, 'Keep comments under 1,000 characters'),
})

azoneRouter.get(
  '/announcements',
  handler(async (req) => {
    const list = await db()
      .select()
      .from(announcements)
      .where(await visibleTo(employeeIdOf(req)))
      .orderBy(desc(announcements.pinned), desc(announcements.publishedAt))
      .limit(50)
    const counts = await commentCountsFor(list.map((a) => a.id))
    return list.map((a) => azoneAnnouncement(a, counts.get(a.id) ?? 0))
  }),
)

azoneRouter.get(
  '/announcements/:id',
  handler(async (req) => {
    const annId = uuid(req.params.id, 'Announcement')
    const [a] = await db()
      .select()
      .from(announcements)
      .where(and(eq(announcements.id, annId), await visibleTo(employeeIdOf(req))))
    if (!a) throw notFound('Announcement')
    const counts = await commentCountsFor([a.id])
    return azoneAnnouncement(a, counts.get(a.id) ?? 0)
  }),
)

azoneRouter.get(
  '/announcements/:id/comments',
  handler(async (req) => {
    const empId = employeeIdOf(req)
    const userId = auth(req).userId
    const annId = uuid(req.params.id, 'Announcement')
    const [a] = await db()
      .select({ id: announcements.id })
      .from(announcements)
      .where(and(eq(announcements.id, annId), await visibleTo(empId)))
    if (!a) throw notFound('Announcement')

    const rows = await db()
      .select()
      .from(announcementComments)
      .where(eq(announcementComments.announcementId, annId))
      .orderBy(asc(announcementComments.createdAt))
      .limit(200)

    const empIds = [...new Set(rows.map((r) => r.employeeId).filter((x): x is string => Boolean(x)))]
    const avatars = empIds.length
      ? await db()
          .select({ employeeId: employeeAvatars.employeeId, dataUrl: employeeAvatars.dataUrl })
          .from(employeeAvatars)
          .where(inArray(employeeAvatars.employeeId, empIds))
      : []
    const avatarMap = new Map(avatars.map((x) => [x.employeeId, x.dataUrl]))

    return rows.map((r) => ({
      id: r.id,
      announcementId: r.announcementId,
      authorName: r.authorName,
      authorTitle: r.authorTitle,
      avatarUrl: r.employeeId ? (avatarMap.get(r.employeeId) ?? null) : null,
      body: r.body,
      createdAt: r.createdAt.toISOString(),
      isMine: r.userId === userId || r.employeeId === empId,
    }))
  }),
)

azoneRouter.post(
  '/announcements/:id/comments',
  handler(async (req, res) => {
    const empId = employeeIdOf(req)
    const userId = auth(req).userId
    const annId = uuid(req.params.id, 'Announcement')
    const [a] = await db()
      .select({ id: announcements.id })
      .from(announcements)
      .where(and(eq(announcements.id, annId), await visibleTo(empId)))
    if (!a) throw notFound('Announcement')

    const { body } = parse(commentSchema, req.body)
    const emp = await me(empId)
    const authorName = `${emp.firstName} ${emp.lastName}`.trim()
    const [created] = await db()
      .insert(announcementComments)
      .values({
        announcementId: annId,
        userId,
        employeeId: empId,
        authorName,
        authorTitle: emp.position || emp.department || 'Employee',
        body,
      })
      .returning()

    const avatarUrl = await getAvatar(empId)
    res.status(201)
    return {
      id: created.id,
      announcementId: created.announcementId,
      authorName: created.authorName,
      authorTitle: created.authorTitle,
      avatarUrl,
      body: created.body,
      createdAt: created.createdAt.toISOString(),
      isMine: true,
    }
  }),
)

azoneRouter.delete(
  '/announcements/:id/comments/:commentId',
  handler(async (req, res) => {
    const empId = employeeIdOf(req)
    const userId = auth(req).userId
    const annId = uuid(req.params.id, 'Announcement')
    const commentId = uuid(req.params.commentId, 'Comment')
    const [existing] = await db()
      .select()
      .from(announcementComments)
      .where(and(eq(announcementComments.id, commentId), eq(announcementComments.announcementId, annId)))
    if (!existing) throw notFound('Comment')
    if (existing.userId !== userId && existing.employeeId !== empId) throw forbidden('You can only delete your own comments')
    await db().delete(announcementComments).where(eq(announcementComments.id, commentId))
    res.status(204).end()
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
    // Upcoming holidays come from APAY's holiday calendar (same shape AZONE has always received)
    const upcoming = await db().select().from(holidays).where(gte(holidays.date, today)).orderBy(asc(holidays.date))
    return {
      ...company,
      holidays: upcoming.map((h) => ({ date: h.date, name: h.name, type: h.type === 'regular' ? 'Regular' : 'Special' })),
    }
  }),
)
