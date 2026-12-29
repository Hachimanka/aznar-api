import bcrypt from 'bcryptjs'
import { Router, type Request } from 'express'
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../config.js'
import { db, type Exec, type Tx } from '../db/index.js'
import { adjustments, announcementComments, announcements, attendance, attendanceOverrides, auditLog, crewAssignments, employeeAvatars, employeeRecordKinds, employeeRecords, employeeRequests, employees, holidays, leaves, overtime, payrollLines, payrollPeriods, shifts, users } from '../db/schema.js'
import { OFFICIAL_HOLIDAYS } from '../lib/holidays.js'
import { movementFor, recordLabels, recordSchemas } from '../services/employeeRecords.js'
import { applyFiling, assertDatesOpen, assertEmployed, filingTitles, isFilingKind, parseFiling } from '../services/filings.js'
import { HttpError, badRequest, conflict, forbidden, handler, isUuid, isoDay, notFound, parse, pesoString, uuid } from '../lib/http.js'
import { canUseApay, staffRoles, type StaffRole } from '../lib/permissions.js'
import { loadRoleMatrix } from '../services/roles.js'
import { auth, requireAny, requireAuth, requirePermission, signToken } from '../middleware/auth.js'
import { announcementVisibleTo, assertEmployeesIn, guardCompanyRecords, ofCompanyEmployees, requireCompany } from '../middleware/company.js'
import { companiesOf, companyNames, companyOf, isCompany, type Company } from '../lib/company.js'
import { loadCompanies, updateCompany } from '../services/companies.js'
import { newPasswordSchema } from './azone.js'
import { cutoffAttendance, dailyAttendance, employeeMonthlyAttendance, punchInstants } from '../services/attendance.js'
import { manilaDate } from '../lib/dates.js'
import { audit, getAvatar, getCompanyProfile, getPayrollSettings, notify, saveSetting } from '../services/core.js'
import { computePeriod, ensureCurrentPeriod, reopenForAttendance, transitionPeriod } from '../services/payroll.js'
import { temporaryPassword } from './passwordResets.js'
import { loanLedger } from '../services/loans.js'
import { specialPayRouter } from './specialPay.js'
import { reportsRouter } from './reports.js'
import { shippingRouter } from './shipping.js'
import { syncCrewForEmployeeDepartment } from '../services/shipping.js'
import { traineesRouter } from './trainees.js'
import { markApplicantHired, platformRouter } from './platform.js'
import { payslipEmailLog, sendPayslipEmails } from '../services/payslipMail.js'
import { apayAdjustment, apayAnnouncement, apayAudit, apayEmployee, apayEmployeeProfile, apayEmployeeRecord, apayLeave, apayLine, apayOvertime, apayPeriod, apayRequest } from '../services/serializers.js'

/** HR / payroll operations. Staff accounts only; each write checks a permission. */
export const apayRouter = Router()
/** POST here is the only thing a session signed in with a temporary password may do. */
const CHANGE_PASSWORD_PATH = '/me/password'

apayRouter.use(requireAuth('apay'), (req, _res, next) => {
  // Access rights & companies can change while someone is signed in: check current state on every request
  const a = auth(req)
  Promise.all([loadCompanies(), loadRoleMatrix(), db().select({ active: users.active }).from(users).where(eq(users.id, a.userId))])
    .then(([, , [u]]) => {
      if (!u?.active) return next(new HttpError(401, 'Your APAY account has been deactivated. Contact HR if this is a mistake.'))
      if (!(staffRoles.includes(a.role as StaffRole) && canUseApay(a.role))) return next(forbidden())
      // Server-side gate for the forced change: nothing else works (even by calling the API directly) until it's done
      if (a.mustChangePassword && !(req.method === 'POST' && req.path === CHANGE_PASSWORD_PATH)) return next(forbidden('Please choose a new password first.'))
      next()
    })
    .catch(next)
})

// Everything below works inside the company chosen after sign-in (X-Company header) — see middleware/company.ts
apayRouter.use(requireCompany(['/me', '/companies', CHANGE_PASSWORD_PATH]))
guardCompanyRecords(apayRouter)

/** Replace a temporary password (new staff account or reset); returns a fresh session without the "must change" mark */
apayRouter.post(
  CHANGE_PASSWORD_PATH,
  handler(async (req) => {
    const { currentPassword, newPassword } = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: newPasswordSchema }), req.body)
    const a = auth(req)
    const [user] = await db().select().from(users).where(eq(users.id, a.userId))
    if (!user || !user.active) throw notFound('Account')
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) throw badRequest('Your current password is incorrect')
    if (await bcrypt.compare(newPassword, user.passwordHash)) throw badRequest('Choose a password different from your current one')
    const [saved] = await db()
      .update(users)
      .set({ passwordHash: await bcrypt.hash(newPassword, 10), mustChangePassword: false })
      .where(eq(users.id, user.id))
      .returning()
    await db().insert(auditLog).values({ actor: user.name, actorId: user.id, action: 'Changed their APAY password', target: user.email })
    return {
      token: signToken({ userId: saved.id, name: saved.name, role: saved.role, employeeId: saved.employeeId ?? undefined, app: 'apay' }),
      mustChangePassword: false,
    }
  }),
)

async function employeeIndex(ids?: string[], company?: Company) {
  if (ids && !ids.length) return new Map()
  const list = await db()
    .select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, department: employees.department })
    .from(employees)
    .where(and(ids ? inArray(employees.id, [...new Set(ids)]) : undefined, company ? eq(employees.company, company) : undefined))
  return new Map(list.map((e) => [e.id, e]))
}

/* --------------------------------- Employees --------------------------------- */

const employeeSchema = z.object({
  employeeNo: z.string().trim().min(1).max(30),
  firstName: z.string().trim().min(1).max(60),
  lastName: z.string().trim().min(1).max(60),
  email: z.email(),
  position: z.string().trim().min(2).max(100),
  department: z.string().trim().min(2).max(100),
  employmentType: z.enum(['Regular', 'Probationary', 'Contractual']),
  status: z.enum(['active', 'on_leave', 'resigned']),
  monthlyBasic: pesoString,
  hireDate: isoDay,
  taxStatus: z.enum(['S', 'ME', 'S1', 'ME1', 'ME2']),
  bank: z.object({ name: z.string().max(60), account: z.string().max(40) }).optional(),
  govIds: z.object({ sss: z.string().max(30), philhealth: z.string().max(30), pagibig: z.string().max(30), tin: z.string().max(30) }).optional(),
  // HRIS profile — optional so older clients that don't send them leave the stored values alone
  middleName: z.string().trim().max(60).optional(),
  gender: z.enum(['', 'male', 'female']).optional(),
  civilStatus: z.enum(['', 'single', 'married', 'widowed', 'separated', 'annulled']).optional(),
  address: z.string().trim().max(300).optional(),
  permanentAddress: z.string().trim().max(300).optional(),
  birthday: z.union([isoDay, z.literal('')]).optional(),
  spouseName: z.string().trim().max(120).optional(),
  payBasis: z.enum(['monthly', 'daily']).optional(),
  level: z.string().trim().max(60).optional(),
  skills: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
  /** null = company default shift */
  shiftId: z.uuid().nullable().optional(),
})

/** A shift being assigned must exist and be active (keeping an already-assigned inactive one is fine). */
async function checkShift(shiftId: string | null | undefined, current?: string | null, q: Exec = db()) {
  if (!shiftId || shiftId === current) return
  const [s] = await q.select({ active: shifts.active }).from(shifts).where(eq(shifts.id, shiftId))
  if (!s) throw badRequest('shiftId: Unknown shift')
  if (!s.active) throw badRequest('shiftId: That shift is inactive')
}

/** Masked values coming back from the UI (e.g. "••••1234") must never overwrite the real ones. */
const real = (v: string | undefined) => (v && !v.includes('•') && v !== '—' ? v : undefined)

function employeeValues(input: z.infer<typeof employeeSchema>) {
  const { bank, govIds, email, birthday, skills, ...rest } = input
  const values = {
    ...rest,
    birthday: birthday === undefined ? undefined : birthday || null,
    skills: skills && [...new Set(skills)],
    email: email.toLowerCase(),
    bankName: real(bank?.name),
    bankAccount: real(bank?.account),
    sss: real(govIds?.sss),
    philhealth: real(govIds?.philhealth),
    pagibig: real(govIds?.pagibig),
    tin: real(govIds?.tin),
  }
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as typeof rest & { email: string; birthday?: string | null; skills?: string[] }
}

/**
 * The list carries only each AZONE photo's version (when it last changed), not the image itself — photos are
 * 15–40 KB each, so the UI fetches them one by one for the rows on screen and caches them per version.
 */
apayRouter.get(
  '/employees',
  handler(async (req) => {
    const rows = await db()
      .select({ e: employees, avatarAt: employeeAvatars.updatedAt })
      .from(employees)
      .leftJoin(employeeAvatars, eq(employeeAvatars.employeeId, employees.id))
      .where(eq(employees.company, companyOf(req)))
      .orderBy(asc(employees.lastName))
    return rows.map(({ e, avatarAt }) => ({ ...apayEmployee(e), avatarVersion: avatarAt ? avatarAt.toISOString() : null }))
  }),
)

/** One employee with their AZONE profile (contact details they keep up to date, and their photo). */
apayRouter.get(
  '/employees/:id',
  handler(async (req) => {
    const [e] = await db()
      .select()
      .from(employees)
      .where(eq(employees.id, uuid(req.params.id, 'Employee')))
    if (!e) throw notFound('Employee')
    return apayEmployeeProfile(e, await getAvatar(e.id))
  }),
)

/** An employee's AZONE profile photo (a data URL), or null when they haven't set one. */
apayRouter.get(
  '/employees/:id/avatar',
  handler(async (req) => ({ dataUrl: await getAvatar(uuid(req.params.id, 'Employee')) })),
)

/**
 * Adding an employee also creates their AZONE login (work email + a temporary password). Both are written
 * together, so there's never an employee without an account or the other way round. The temporary password
 * is returned once for HR to hand over; only its hash is stored.
 */
apayRouter.post(
  '/employees',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const { applicantId, ...input } = parse(employeeSchema.extend({ applicantId: z.uuid().optional() }), req.body)
    await checkShift(input.shiftId)
    const values = employeeValues(input)
    const temp = temporaryPassword()
    const passwordHash = await bcrypt.hash(temp, 10)
    const e = await db().transaction(async (tx) => {
      const [dupNo] = await tx.select({ id: employees.id }).from(employees).where(eq(employees.employeeNo, values.employeeNo))
      if (dupNo) throw conflict(`Employee No. ${values.employeeNo} is already used`)
      const [dupEmail] = await tx.select({ id: users.id }).from(users).where(eq(users.email, values.email))
      if (dupEmail) throw conflict(`An account with ${values.email} already exists — use a different work email`)
      const [created] = await tx
        .insert(employees)
        .values({ ...values, company: companyOf(req) })
        .returning()
      await tx.insert(users).values({
        email: values.email,
        passwordHash,
        name: `${created.firstName} ${created.lastName}`,
        title: created.position,
        role: 'employee',
        employeeId: created.id,
        // HR hands over a temporary password; AZONE makes them choose their own on first sign-in
        mustChangePassword: true,
      })
      await tx.insert(employeeRecords).values({
        employeeId: created.id,
        kind: 'movement',
        auto: true,
        createdById: auth(req).userId,
        data: { effectiveDate: created.hireDate, type: 'hire', details: `Hired as ${created.position} · ${created.department} (${created.employmentType})`, remarks: '' },
      })
      // If hired directly into a vessel department, record their active embarkation in Fleet & Crew
      await syncCrewForEmployeeDepartment({ employee: created, isNew: true, createdById: auth(req).userId }, tx)
      // Hiring from applicant tracking: link the application (and its pre-employment documents) to the 201 file
      if (applicantId) await markApplicantHired(applicantId, created.id, auth(req).name, tx, companyOf(req))
      await audit(req, applicantId ? 'Hired applicant (employee and AZONE account added)' : 'Added employee and AZONE account', `${created.firstName} ${created.lastName}`, tx)
      return created
    })
    res.status(201)
    return { employee: apayEmployee(e), account: { email: values.email, temporaryPassword: temp } }
  }),
)

apayRouter.put(
  '/employees/:id',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const input = parse(employeeSchema, req.body)
    const id = uuid(req.params.id, 'Employee')
    const e = await db().transaction(async (tx) => {
      const [before] = await tx.select().from(employees).where(eq(employees.id, id)).for('update')
      if (!before) throw notFound('Employee')
      await checkShift(input.shiftId, before.shiftId, tx)
      const [after] = await tx.update(employees).set(employeeValues(input)).where(eq(employees.id, id)).returning()
      // Position, department, rate, level and status changes are kept as the employee's movement history
      const move = movementFor(before, after)
      if (move) {
        await tx.insert(employeeRecords).values({
          employeeId: id,
          kind: 'movement',
          auto: true,
          createdById: auth(req).userId,
          data: { effectiveDate: manilaDate(), ...move, remarks: '' },
        })
      }
      // Keep Fleet & Crew synced when moving an employee onto, between, or off a vessel department
      await syncCrewForEmployeeDepartment({ employee: after, previousDepartment: before.department, createdById: auth(req).userId }, tx)
      await audit(req, 'Updated employee', `${after.firstName} ${after.lastName}`, tx)
      return after
    })
    return apayEmployee(e)
  }),
)

/**
 * Move an employee to another company (their employer of record). Needs access to both companies. Their history
 * (201 file, attendance, released payslips) moves with them; an open payroll of the old company is sent back to
 * draft so it's recomputed without them, and a payroll already under review/approved must be finished first.
 */
apayRouter.post(
  '/employees/:id/transfer',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Employee')
    const from = companyOf(req)
    const input = parse(
      z.object({
        company: z
          .string()
          .trim()
          .transform((v) => v.toUpperCase())
          .refine((v) => isCompany(v), 'Unknown or inactive company'),
        effectiveDate: isoDay.optional(),
        remarks: z.string().trim().max(500).default(''),
      }),
      req.body,
    )
    if (input.company === from) throw badRequest('The employee is already in this company')
    if (!companiesOf(auth(req).role).includes(input.company)) throw forbidden(`You don’t have access to ${companyNames[input.company]}`)
    const e = await db().transaction(async (tx) => {
      const [before] = await tx.select().from(employees).where(eq(employees.id, id)).for('update')
      if (!before) throw notFound('Employee')
      if (before.status === 'resigned') throw conflict('A separated employee can’t be transferred')
      const [aboard] = await tx
        .select({ id: crewAssignments.id })
        .from(crewAssignments)
        .where(and(eq(crewAssignments.employeeId, id), isNull(crewAssignments.disembarkDate)))
      if (aboard) throw conflict('Disembark them first — they’re still aboard a vessel of this company')
      const open = await tx
        .select({ id: payrollPeriods.id, label: payrollPeriods.label, status: payrollPeriods.status })
        .from(payrollLines)
        .innerJoin(payrollPeriods, eq(payrollPeriods.id, payrollLines.periodId))
        .where(and(eq(payrollLines.employeeId, id), eq(payrollPeriods.company, from), inArray(payrollPeriods.status, ['computed', 'review', 'approved'])))
      const locked = open.find((p) => p.status !== 'computed')
      if (locked) throw conflict(`They’re on the ${locked.label} payroll, which is ${locked.status} — release or return it first`)
      for (const p of open) await reopenForAttendance(p.id, tx)
      const [after] = await tx.update(employees).set({ company: input.company }).where(eq(employees.id, id)).returning()
      await tx.insert(employeeRecords).values({
        employeeId: id,
        kind: 'movement',
        auto: true,
        createdById: auth(req).userId,
        data: {
          effectiveDate: input.effectiveDate ?? manilaDate(),
          type: 'transfer',
          details: `Transferred from ${companyNames[from]} to ${companyNames[input.company]}`,
          remarks: input.remarks,
        },
      })
      await audit(req, `Transferred employee to ${input.company}`, `${after.firstName} ${after.lastName}`, tx)
      return after
    })
    return apayEmployee(e)
  }),
)

/* ------------------------- Employee 201 file records ------------------------- */

const recordKind = z.enum(employeeRecordKinds)

async function employeeName(id: string) {
  const [e] = await db().select({ firstName: employees.firstName, lastName: employees.lastName }).from(employees).where(eq(employees.id, id))
  if (!e) throw notFound('Employee')
  return `${e.firstName} ${e.lastName}`
}

/** Every 201-file record of one employee (children, education, trainings, licenses, medical, movement…). */
apayRouter.get(
  '/employees/:id/records',
  handler(async (req) => {
    const id = uuid(req.params.id, 'Employee')
    await employeeName(id)
    const rows = await db().select().from(employeeRecords).where(eq(employeeRecords.employeeId, id)).orderBy(desc(employeeRecords.createdAt))
    return rows.map(apayEmployeeRecord)
  }),
)

apayRouter.post(
  '/employees/:id/records',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const id = uuid(req.params.id, 'Employee')
    const { kind, data } = parse(z.object({ kind: recordKind, data: z.unknown() }), req.body)
    if (kind === 'movement' && (data as { type?: string } | null)?.type === 'hire') throw badRequest('The hire entry is logged automatically')
    const valid = parse(recordSchemas[kind], data) as Record<string, unknown>
    const name = await employeeName(id)
    const [row] = await db().insert(employeeRecords).values({ employeeId: id, kind, data: valid, createdById: auth(req).userId }).returning()
    await audit(req, `Added ${recordLabels[kind]} record`, name)
    res.status(201)
    return apayEmployeeRecord(row)
  }),
)

/** A record HR may change: it must belong to the employee in the URL and not be an automatic movement entry. */
async function editableRecord(req: Request) {
  const employeeId = uuid(req.params.id, 'Employee')
  const [row] = await db()
    .select()
    .from(employeeRecords)
    .where(and(eq(employeeRecords.id, uuid(req.params.recordId, 'Record')), eq(employeeRecords.employeeId, employeeId)))
  if (!row) throw notFound('Record')
  if (row.auto) throw forbidden('Movement logged automatically from employee changes can’t be edited or deleted')
  return row
}

apayRouter.put(
  '/employees/:id/records/:recordId',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const row = await editableRecord(req)
    const { data } = parse(z.object({ data: z.unknown() }), req.body)
    const valid = parse(recordSchemas[row.kind], data) as Record<string, unknown>
    const [updated] = await db().update(employeeRecords).set({ data: valid }).where(eq(employeeRecords.id, row.id)).returning()
    await audit(req, `Updated ${recordLabels[row.kind]} record`, await employeeName(row.employeeId))
    return apayEmployeeRecord(updated)
  }),
)

apayRouter.delete(
  '/employees/:id/records/:recordId',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const row = await editableRecord(req)
    await db().delete(employeeRecords).where(eq(employeeRecords.id, row.id))
    await audit(req, `Deleted ${recordLabels[row.kind]} record`, await employeeName(row.employeeId))
    res.status(204).end()
  }),
)

/* ---------------------------------- Periods ---------------------------------- */

apayRouter.get(
  '/periods',
  handler(async (req) => {
    const company = companyOf(req)
    await ensureCurrentPeriod(company)
    return (await db().select().from(payrollPeriods).where(eq(payrollPeriods.company, company)).orderBy(desc(payrollPeriods.endDate)).limit(48)).map(apayPeriod)
  }),
)

async function findPeriod(req: Request) {
  const [p] = await db()
    .select()
    .from(payrollPeriods)
    .where(eq(payrollPeriods.id, uuid(req.params.id, 'Payroll period')))
  if (!p) throw notFound('Payroll period')
  return p
}

apayRouter.get(
  '/periods/:id',
  handler(async (req) => apayPeriod(await findPeriod(req))),
)

async function attendanceRows(p: typeof payrollPeriods.$inferSelect, q: Exec = db()) {
  const staff = await q
    .select()
    .from(employees)
    .where(and(eq(employees.company, p.company), ne(employees.status, 'resigned'), lte(employees.hireDate, p.endDate)))
    .orderBy(asc(employees.lastName))
  const summary = await cutoffAttendance(
    p,
    staff.map((e) => e.id),
    q,
  )
  return staff.map((e) => {
    const s = summary.get(e.id)!
    return {
      employeeId: e.id,
      employeeNo: e.employeeNo,
      name: `${e.firstName} ${e.lastName}`,
      department: e.department,
      workingDays: s.workingDays,
      daysPresent: s.daysPresent,
      absentDays: s.absentDays,
      lateMinutes: s.lateMinutes,
      overtimeHours: s.overtimeHours,
      paidLeaveDays: s.paidLeaveDays,
      unpaidLeaveDays: s.unpaidLeaveDays,
      upcomingDays: s.upcomingDays,
      source: s.source,
    }
  })
}

apayRouter.get(
  '/periods/:id/attendance',
  handler(async (req) => attendanceRows(await findPeriod(req))),
)

const halfDays = z.number().min(0).max(31).multipleOf(0.5, 'Use whole or half days')
const attendanceSchema = z.object({
  source: z.enum(['manual', 'upload']),
  rows: z
    .array(
      z.object({
        employeeId: z.string(),
        daysPresent: halfDays,
        absentDays: halfDays,
        lateMinutes: z.number().int().min(0).max(10_000),
        paidLeaveDays: halfDays,
        unpaidLeaveDays: halfDays,
      }),
    )
    .min(1)
    .max(2000),
})

/** HR edits one row or uploads a whole cut-off; these replace the DTR summary for those employees. */
apayRouter.put(
  '/periods/:id/attendance',
  requirePermission('attendance.manage'),
  handler(async (req) => {
    const { source, rows } = parse(attendanceSchema, req.body)
    const id = uuid(req.params.id, 'Payroll period')
    const a = auth(req)
    return db().transaction(async (tx) => {
      const p = await reopenForAttendance(id, tx)
      const current = new Map((await attendanceRows(p, tx)).map((r) => [r.employeeId, r]))
      const problems: string[] = []
      for (const r of rows) {
        const cur = current.get(r.employeeId)
        if (!cur) problems.push(`Unknown or inactive employee (${r.employeeId})`)
        else if (r.daysPresent + r.absentDays + r.paidLeaveDays + r.unpaidLeaveDays !== cur.workingDays)
          problems.push(`${cur.name}: present + absent + leave must equal ${cur.workingDays} working days`)
      }
      if (problems.length) throw badRequest(problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''))

      await tx
        .insert(attendanceOverrides)
        .values(rows.map((r) => ({ ...r, periodId: p.id, source, updatedById: a.userId })))
        .onConflictDoUpdate({
          target: [attendanceOverrides.periodId, attendanceOverrides.employeeId],
          set: {
            daysPresent: sql`excluded.days_present`,
            absentDays: sql`excluded.absent_days`,
            lateMinutes: sql`excluded.late_minutes`,
            paidLeaveDays: sql`excluded.paid_leave_days`,
            unpaidLeaveDays: sql`excluded.unpaid_leave_days`,
            source: sql`excluded.source`,
            updatedById: sql`excluded.updated_by_id`,
            updatedAt: new Date(),
          },
        })
      const target = source === 'upload' ? `${p.label} · ${rows.length} employees` : `${p.label} · ${current.get(rows[0].employeeId)!.name}`
      await audit(req, source === 'upload' ? 'Uploaded attendance' : 'Edited attendance', target, tx)
      return attendanceRows(p, tx)
    })
  }),
)

/** Drop HR's override so the employee's cut-off goes back to the DTR-derived numbers. */
apayRouter.delete(
  '/periods/:id/attendance/:employeeId',
  requirePermission('attendance.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Payroll period')
    const employeeId = uuid(req.params.employeeId, 'Employee')
    return db().transaction(async (tx) => {
      const p = await reopenForAttendance(id, tx)
      const [gone] = await tx
        .delete(attendanceOverrides)
        .where(and(eq(attendanceOverrides.periodId, p.id), eq(attendanceOverrides.employeeId, employeeId)))
        .returning()
      if (!gone) throw notFound('Attendance override')
      const rows = await attendanceRows(p, tx)
      await audit(req, 'Reset attendance to DTR', `${p.label} · ${rows.find((r) => r.employeeId === employeeId)?.name ?? ''}`, tx)
      return rows
    })
  }),
)

apayRouter.get(
  '/periods/:id/lines',
  handler(async (req) => {
    const p = await findPeriod(req)
    return (await db().select().from(payrollLines).where(eq(payrollLines.periodId, p.id)).orderBy(asc(payrollLines.name))).map(apayLine)
  }),
)

apayRouter.post(
  '/periods/:id/compute',
  requirePermission('payroll.process'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Payroll period')
    // Replacing every line of a cut-off happens all-or-nothing
    const period = await db().transaction(async (tx) => {
      const p = await computePeriod(id, { userId: auth(req).userId }, tx)
      await audit(req, 'Computed payroll', p.label, tx)
      return p
    })
    return apayPeriod(period)
  }),
)

const actionLabels = {
  draft: 'Returned payroll to draft',
  review: 'Submitted payroll for review',
  computed: 'Returned payroll for changes',
  approved: 'Approved payroll',
  released: 'Released payroll',
} as const

apayRouter.post(
  '/periods/:id/status',
  requireAny('payroll.process', 'payroll.approve', 'payroll.release'),
  handler(async (req) => {
    const { status } = parse(z.object({ status: z.enum(['draft', 'computed', 'review', 'approved', 'released']) }), req.body)
    const id = uuid(req.params.id, 'Payroll period')
    const a = auth(req)
    const period = await db().transaction(async (tx) => {
      const p = await transitionPeriod(id, status, { userId: a.userId, name: a.name, role: a.role }, tx)
      await audit(req, actionLabels[status], p.label, tx)
      return p
    })
    // After commit, in the background: a slow mail server never holds up or undoes the release
    if (status === 'released' && (await getPayrollSettings()).emailPayslips) {
      void sendPayslipEmails(period.id).catch((e) => console.error('[mail] payslip emails failed:', e instanceof Error ? e.message : e))
    }
    return apayPeriod(period)
  }),
)

/** Payslip email log of a payroll, and whether an email server is set up */
apayRouter.get(
  '/periods/:id/payslip-emails',
  handler(async (req) => ({ configured: !!config.SMTP_HOST, log: await payslipEmailLog(uuid(req.params.id, 'Payroll period')) })),
)

/** Resend payslip emails — to everyone on a released payroll, or to the listed employees */
apayRouter.post(
  '/periods/:id/payslip-emails',
  requirePermission('payroll.release'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Payroll period')
    const { employeeIds } = parse(z.object({ employeeIds: z.array(z.uuid()).min(1).max(1000).optional() }), req.body ?? {})
    const result = await sendPayslipEmails(id, { employeeIds, sentById: auth(req).userId })
    const [p] = await db().select({ label: payrollPeriods.label }).from(payrollPeriods).where(eq(payrollPeriods.id, id))
    await audit(req, 'Resent payslip emails', `${p?.label ?? ''} · ${employeeIds ? `${employeeIds.length} employee(s)` : 'everyone'}`)
    return result
  }),
)

/* ------------------------- Allowances & deductions ------------------------- */

const adjustmentSchema = z
  .object({
    employeeId: z.string(),
    kind: z.enum(['allowance', 'deduction']),
    category: z.enum(['de_minimis', 'taxable', 'loan', 'other']),
    name: z.string().trim().min(2).max(80),
    amount: pesoString,
    balance: pesoString.optional(),
    /** Loans only */
    loanType: z.enum(['sss', 'pagibig', 'company', 'cash_advance', 'other']).optional(),
    principal: pesoString.optional(),
    startDate: isoDay.optional(),
    active: z.boolean().default(true),
  })
  .refine((v) => (v.kind === 'allowance' ? ['de_minimis', 'taxable'] : ['loan', 'other']).includes(v.category), {
    message: 'Category does not match kind',
    path: ['category'],
  })
  .refine((v) => !v.principal || !v.balance || Number(v.balance) <= Number(v.principal), {
    message: 'The balance can’t be more than the amount borrowed',
    path: ['balance'],
  })

apayRouter.get(
  '/adjustments',
  handler(async (req) => {
    const company = companyOf(req)
    const list = await db().select().from(adjustments).where(ofCompanyEmployees(adjustments.employeeId, company)).orderBy(desc(adjustments.createdAt))
    const emps = await employeeIndex(undefined, company)
    return list.map((a) => apayAdjustment(a, emps.get(a.employeeId)))
  }),
)

async function saveAdjustment(req: Request, id?: string) {
  const input = parse(adjustmentSchema, req.body)
  const emp = (await employeeIndex([uuid(input.employeeId, 'Employee')], companyOf(req))).get(input.employeeId)
  if (!emp) throw notFound('Employee')
  const loan = input.category === 'loan'
  const values = {
    ...input,
    balance: input.balance ?? null,
    loanType: loan ? (input.loanType ?? 'other') : null,
    principal: loan ? (input.principal ?? null) : null,
    startDate: loan ? (input.startDate ?? null) : null,
  }
  const [doc] = id
    ? await db().update(adjustments).set(values).where(eq(adjustments.id, id)).returning()
    : await db().insert(adjustments).values(values).returning()
  if (!doc) throw notFound('Adjustment')
  await audit(req, id ? `Updated ${input.kind}` : `Added ${input.kind}`, `${input.name} · ${emp.firstName} ${emp.lastName}`)
  return apayAdjustment(doc, emp)
}

apayRouter.post(
  '/adjustments',
  requirePermission('adjustments.manage'),
  handler(async (req, res) => {
    const out = await saveAdjustment(req)
    res.status(201)
    return out
  }),
)

apayRouter.put(
  '/adjustments/:id',
  requirePermission('adjustments.manage'),
  handler((req) => saveAdjustment(req, uuid(req.params.id, 'Adjustment'))),
)

/** Loan ledger (checklist #37): every loan with its payments from released payslips. `?employeeId=` for one employee. */
apayRouter.get(
  '/loans',
  handler(async (req) => {
    const employeeId = typeof req.query.employeeId === 'string' ? uuid(req.query.employeeId, 'Employee') : undefined
    const company = companyOf(req)
    if (employeeId) await assertEmployeesIn([employeeId], company)
    const list = await loanLedger(employeeId ? [employeeId] : undefined, company)
    const emps = await employeeIndex([...new Set(list.map((l) => l.employeeId))])
    return list.map((l) => {
      const e = emps.get(l.employeeId)
      return { ...l, employeeName: e ? `${e.firstName} ${e.lastName}` : 'Unknown' }
    })
  }),
)

/* ---------------------------------- Overtime ---------------------------------- */

apayRouter.get(
  '/overtime',
  handler(async (req) => {
    const list = await db().select().from(overtime).where(ofCompanyEmployees(overtime.employeeId, companyOf(req))).orderBy(desc(overtime.date)).limit(200)
    const emps = await employeeIndex(list.map((o) => o.employeeId))
    return list.map((o) => apayOvertime(o, emps.get(o.employeeId)))
  }),
)

const decisionSchema = z.object({ status: z.enum(['approved', 'rejected']) })

apayRouter.post(
  '/overtime/:id/decision',
  requirePermission('overtime.decide'),
  handler(async (req) => {
    const { status } = parse(decisionSchema, req.body)
    const [o] = await db()
      .update(overtime)
      .set({ status, decidedBy: auth(req).name })
      .where(and(eq(overtime.id, uuid(req.params.id, 'Overtime request')), eq(overtime.status, 'pending')))
      .returning()
    if (!o) throw notFound('Pending overtime request')
    const emp = (await employeeIndex([o.employeeId])).get(o.employeeId)
    await notify([o.employeeId], {
      kind: 'request',
      title: `Overtime ${status}`,
      body: `${o.hours} hours on ${o.date} was ${status} by ${auth(req).name}.`,
      link: '/app/requests',
    })
    await audit(req, status === 'approved' ? 'Approved overtime' : 'Rejected overtime', emp ? `${emp.firstName} ${emp.lastName}` : '')
    return apayOvertime(o, emp)
  }),
)

/* ------------------------------- AZONE requests ------------------------------- */

/** Everything employees file under AZONE → Requests (COE, schedule change, overtime, special leaves, others). */
apayRouter.get(
  '/requests',
  handler(async (req) => {
    const list = await db()
      .select()
      .from(employeeRequests)
      .where(ofCompanyEmployees(employeeRequests.employeeId, companyOf(req)))
      .orderBy(desc(employeeRequests.createdAt))
      .limit(300)
    const emps = await employeeIndex(list.map((r) => r.employeeId))
    const linked = list.length
      ? await db()
          .select()
          .from(overtime)
          .where(
            inArray(
              overtime.requestId,
              list.map((r) => r.id),
            ),
          )
      : []
    return list.map((r) =>
      apayRequest(
        r,
        emps.get(r.employeeId),
        linked.find((o) => o.requestId === r.id),
      ),
    )
  }),
)

const requestDecisionSchema = z.object({
  status: z.enum(['approved', 'rejected']),
  /** For overtime: what to pay. Optional when the filing already has its date and hours (the type then follows the date). */
  overtime: z
    .object({
      date: isoDay,
      hours: z.number().min(0.5).max(16).multipleOf(0.5, 'Use whole or half hours'),
      kind: z.enum(['regular', 'restDay', 'specialHoliday', 'regularHoliday']).optional(),
    })
    .optional(),
})

type Decision = z.infer<typeof requestDecisionSchema>

/**
 * Approve or reject one pending request. Approving a time filing applies it (see services/filings.ts): time records
 * are corrected or created, official business counts as worked, overtime is recorded for pay. The cut-off that
 * includes the date goes back to draft if computed; a cut-off under review or later is locked.
 */
async function decideRequest(req: Request, id: string, { status, overtime: ot }: Decision) {
  const a = auth(req)
  const { r, applied } = await db().transaction(async (tx) => {
    const [r] = await tx
      .select()
      .from(employeeRequests)
      .where(and(eq(employeeRequests.id, id), eq(employeeRequests.status, 'pending'), ofCompanyEmployees(employeeRequests.employeeId, companyOf(req))))
      .for('update')
    if (!r) throw notFound('Pending request')

    const applied = status === 'approved' && isFilingKind(r.kind) ? await applyFiling(r, a, tx, ot) : undefined
    const [updated] = await tx.update(employeeRequests).set({ status, decidedBy: a.name }).where(eq(employeeRequests.id, r.id)).returning()
    // Same connection as the transaction (a second pooled query here could wait on this one)
    const [emp] = await tx.select({ firstName: employees.firstName, lastName: employees.lastName }).from(employees).where(eq(employees.id, r.employeeId))
    const who = emp ? `${emp.firstName} ${emp.lastName}` : ''
    await audit(req, `${status === 'approved' ? 'Approved' : 'Rejected'} ${r.title.toLowerCase()}`, applied?.summary ? `${who} · ${applied.summary}` : who, tx)
    return { r: updated, applied }
  })
  await notify([r.employeeId], {
    kind: 'request',
    title: `${r.title} ${status}`,
    body: applied?.note || `Your ${r.title.toLowerCase()} was ${status} by ${a.name}.`,
    link: '/app/requests',
  })
  return apayRequest(r, (await employeeIndex([r.employeeId])).get(r.employeeId), applied?.overtime)
}

apayRouter.post(
  '/requests/:id/decision',
  requirePermission('overtime.decide'),
  handler(async (req) => decideRequest(req, uuid(req.params.id, 'Request'), parse(requestDecisionSchema, req.body))),
)

/** Approve or reject several requests at once. Each is decided on its own; one failing doesn't stop the rest. */
apayRouter.post(
  '/requests/decisions',
  requirePermission('overtime.decide'),
  handler(async (req) => {
    const { ids, status } = parse(z.object({ ids: z.array(z.uuid()).min(1).max(100), status: z.enum(['approved', 'rejected']) }), req.body)
    const results: { id: string; ok: boolean; error?: string }[] = []
    for (const id of [...new Set(ids)]) {
      try {
        await decideRequest(req, id, { status })
        results.push({ id, ok: true })
      } catch (err) {
        results.push({ id, ok: false, error: err instanceof Error ? err.message : 'Failed' })
      }
    }
    return { results }
  }),
)

const hrFilingSchema = z.object({
  employeeId: z.uuid(),
  kind: z.enum(['dtr_discrepancy', 'no_dtr', 'undertime', 'official_business', 'overtime']),
  details: z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(1000),
  data: z.unknown(),
  /** File and approve in one step (HR is the approver) */
  approve: z.boolean().default(false),
})

/** HR files a time filing on an employee's behalf (e.g. a biometric outage). Optionally approves it at once. */
apayRouter.post(
  '/requests',
  requirePermission('attendance.manage'),
  handler(async (req, res) => {
    const input = parse(hrFilingSchema, req.body)
    const filing = parseFiling(input.kind, input.data)
    const a = auth(req)
    const r = await db().transaction(async (tx) => {
      const [emp] = await tx
        .select({ firstName: employees.firstName, lastName: employees.lastName })
        .from(employees)
        .where(and(eq(employees.id, input.employeeId), eq(employees.company, companyOf(req))))
      if (!emp) throw notFound('Employee')
      await assertEmployed(input.employeeId, filing.startDate, tx)
      await assertDatesOpen(input.employeeId, filing.startDate, filing.endDate, tx)
      const [created] = await tx
        .insert(employeeRequests)
        .values({
          employeeId: input.employeeId,
          kind: input.kind,
          title: input.kind === 'overtime' ? 'Overtime Request' : filingTitles[input.kind],
          details: input.details,
          data: filing.data,
          startDate: filing.startDate,
          endDate: filing.endDate,
          filedById: a.userId,
        })
        .returning()
      await audit(req, `Filed ${created.title.toLowerCase()} on behalf of employee`, `${emp.firstName} ${emp.lastName} · ${filing.startDate}`, tx)
      return created
    })
    res.status(201)
    if (input.approve) return decideRequest(req, r.id, { status: 'approved' })
    return apayRequest(r, (await employeeIndex([r.employeeId])).get(r.employeeId))
  }),
)

/* ------------------------------ Daily time records ------------------------------ */

apayRouter.get(
  '/attendance/daily',
  handler(async (req) => {
    const { date } = parse(z.object({ date: isoDay }), req.query)
    return dailyAttendance(date, companyOf(req))
  }),
)

const isoMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM')

/** Full 1-month attendance calendar & DTR breakdown for a single employee. */
apayRouter.get(
  '/employees/:id/attendance',
  handler(async (req) => {
    const employeeId = uuid(req.params.id, 'Employee')
    const { month } = parse(z.object({ month: isoMonth.optional() }), req.query)
    const targetMonth = month ?? manilaDate().slice(0, 7)
    const data = await employeeMonthlyAttendance(employeeId, targetMonth, { company: companyOf(req), includeSalary: true })
    if (!data) throw notFound('Employee')
    return data
  }),
)

const clock = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour)')
  .nullable()
const timeRecordsSchema = z.object({
  source: z.enum(['manual', 'upload']),
  rows: z
    .array(z.object({ employeeId: z.string(), date: isoDay, timeIn: clock, breakOut: clock, breakIn: clock, timeOut: clock }))
    .min(1)
    .max(5000),
})

/**
 * HR types or uploads daily time in/out for any employees and days. All-blank times clear that day's record.
 * Days in a payroll under review/approved/released are locked; a computed payroll goes back to draft.
 */
apayRouter.put(
  '/attendance/daily',
  requirePermission('attendance.manage'),
  handler(async (req) => {
    const { source, rows } = parse(timeRecordsSchema, req.body)
    const today = manilaDate()
    const problems: string[] = []
    const seen = new Set<string>()
    const prepared = rows.map((r) => {
      const key = `${r.employeeId}|${r.date}`
      if (seen.has(key)) problems.push(`${r.date}: the same employee appears more than once`)
      seen.add(key)
      if (r.date > today) problems.push(`${r.date}: time records can’t be entered for future days`)
      const t = punchInstants(r.date, r)
      if (!t.ok) problems.push(`${r.date}: ${t.error}`)
      return { ...r, instants: t.ok ? t.value : null }
    })

    return db().transaction(async (tx) => {
      const ids = [...new Set(rows.map((r) => r.employeeId))]
      const active = new Map(
        (
          await tx
            .select()
            .from(employees)
            .where(and(inArray(employees.id, ids.filter(isUuid)), eq(employees.company, companyOf(req)), ne(employees.status, 'resigned')))
        ).map((e) => [e.id, e]),
      )
      for (const r of rows) if (!active.has(r.employeeId)) problems.push(`Unknown or inactive employee (${r.employeeId})`)
      if (problems.length) throw badRequest([...new Set(problems)].slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''))

      // Lock every affected cut-off first (draft/computed only)
      const dates = [...new Set(rows.map((r) => r.date))].sort()
      const periods = await tx
        .select()
        .from(payrollPeriods)
        .where(and(eq(payrollPeriods.company, companyOf(req)), lte(payrollPeriods.startDate, dates[dates.length - 1]), gte(payrollPeriods.endDate, dates[0])))
      for (const p of periods) if (dates.some((d) => p.startDate <= d && d <= p.endDate)) await reopenForAttendance(p.id, tx)

      let saved = 0
      let cleared = 0
      for (const r of prepared) {
        const t = r.instants!
        if (!t.timeIn) {
          const gone = await tx
            .delete(attendance)
            .where(and(eq(attendance.employeeId, r.employeeId), eq(attendance.date, r.date)))
            .returning({ id: attendance.id })
          cleared += gone.length
          continue
        }
        await tx
          .insert(attendance)
          .values({ employeeId: r.employeeId, date: r.date, ...t, source })
          .onConflictDoUpdate({ target: [attendance.employeeId, attendance.date], set: { ...t, source, updatedAt: new Date() } })
        saved++
      }
      const span = dates.length > 1 ? `${dates[0]} – ${dates[dates.length - 1]}` : dates[0]
      await audit(req, source === 'upload' ? 'Uploaded time records' : 'Edited time records', `${span} · ${saved} saved${cleared ? `, ${cleared} cleared` : ''}`, tx)
      return { saved, cleared, dates }
    })
  }),
)

/* ----------------------------------- Leaves ----------------------------------- */

apayRouter.get(
  '/leaves',
  handler(async (req) => {
    const list = await db().select().from(leaves).where(ofCompanyEmployees(leaves.employeeId, companyOf(req))).orderBy(desc(leaves.startDate)).limit(300)
    const emps = await employeeIndex(list.map((l) => l.employeeId))
    return list.map((l) => apayLeave(l, emps.get(l.employeeId)))
  }),
)

apayRouter.post(
  '/leaves/:id/decision',
  requirePermission('attendance.manage'),
  handler(async (req) => {
    const { status } = parse(decisionSchema, req.body)
    const [l] = await db()
      .update(leaves)
      .set({ status, decidedBy: auth(req).name })
      .where(and(eq(leaves.id, uuid(req.params.id, 'Leave')), eq(leaves.status, 'pending')))
      .returning()
    if (!l) throw notFound('Pending leave')
    const emp = (await employeeIndex([l.employeeId])).get(l.employeeId)
    await notify([l.employeeId], {
      kind: 'leave',
      title: `Leave ${status}`,
      body: `Your ${l.days}-day ${l.type} leave was ${status}.`,
      link: '/app/leaves',
    })
    await audit(req, status === 'approved' ? 'Approved leave' : 'Rejected leave', emp ? `${emp.firstName} ${emp.lastName}` : '')
    return apayLeave(l, emp)
  }),
)

/* -------------------------------- Announcements -------------------------------- */

const announcementImageUrl = z
  .string()
  .max(1_600_000, 'Image is too large (keep under 1.2 MB)')
  .refine(
    (v) => v === '' || /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(v) || /^https:\/\/[^\s"'<>]+$/i.test(v),
    'Image must be a valid JPG, PNG, WebP, or an https:// image URL',
  )

const announcementSchema = z
  .object({
    category: z.enum(['HR', 'General', 'Policy', 'Event']),
    title: z.string().trim().min(4).max(140),
    body: z.string().trim().max(5000).default(''),
    status: z.enum(['published', 'draft']),
    audience: z.string().trim().min(2).max(100),
    displayUntil: z
      .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD date format'), z.literal(''), z.null()])
      .optional(),
    imageUrl: z.union([announcementImageUrl, z.null()]).optional(),
    imageMode: z.enum(['background', 'poster']).default('background'),
    /** Post to every company's employees instead of only the company APAY is working in */
    allCompanies: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    const hasImage = Boolean(v.imageUrl)
    if (v.imageMode === 'poster' && !hasImage) {
      ctx.addIssue({ code: 'custom', path: ['imageUrl'], message: 'Upload an image when using Display Image mode' })
    }
    if (!(v.imageMode === 'poster' && hasImage) && v.body.length < 10) {
      ctx.addIssue({ code: 'custom', path: ['body'], message: 'Write a message (at least 10 characters)' })
    }
  })

async function announcementCommentCounts(ids: string[]) {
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

apayRouter.get(
  '/announcements',
  handler(async (req) => {
    const list = await db().select().from(announcements).where(announcementVisibleTo(companyOf(req))).orderBy(desc(announcements.publishedAt)).limit(100)
    const counts = await announcementCommentCounts(list.map((a) => a.id))
    return list.map((a) => apayAnnouncement(a, counts.get(a.id) ?? 0))
  }),
)

apayRouter.get(
  '/announcements/:id/comments',
  handler(async (req) => {
    const annId = uuid(req.params.id, 'Announcement')
    const [a] = await db().select({ id: announcements.id }).from(announcements).where(eq(announcements.id, annId))
    if (!a) throw notFound('Announcement')
    const rows = await db()
      .select()
      .from(announcementComments)
      .where(eq(announcementComments.announcementId, annId))
      .orderBy(asc(announcementComments.createdAt))
      .limit(200)
    return rows.map((r) => ({
      id: r.id,
      announcementId: r.announcementId,
      authorName: r.authorName,
      authorTitle: r.authorTitle,
      body: r.body,
      createdAt: r.createdAt.toISOString(),
    }))
  }),
)

apayRouter.post(
  '/announcements/:id/comments',
  requireAny('announcements.manage', 'payroll.process'),
  handler(async (req, res) => {
    const annId = uuid(req.params.id, 'Announcement')
    const [a] = await db().select({ id: announcements.id }).from(announcements).where(eq(announcements.id, annId))
    if (!a) throw notFound('Announcement')
    const { body } = parse(z.object({ body: z.string().trim().min(1).max(1000) }), req.body)
    const meUser = auth(req)
    const [created] = await db()
      .insert(announcementComments)
      .values({
        announcementId: annId,
        userId: meUser.userId,
        employeeId: meUser.employeeId ?? null,
        authorName: meUser.name,
        authorTitle: 'HR',
        body,
      })
      .returning()
    res.status(201)
    return {
      id: created.id,
      announcementId: created.announcementId,
      authorName: created.authorName,
      authorTitle: created.authorTitle,
      body: created.body,
      createdAt: created.createdAt.toISOString(),
    }
  }),
)

apayRouter.delete(
  '/announcements/:id/comments/:commentId',
  requireAny('announcements.manage', 'payroll.process'),
  handler(async (req, res) => {
    const annId = uuid(req.params.id, 'Announcement')
    const commentId = uuid(req.params.commentId, 'Comment')
    const [removed] = await db()
      .delete(announcementComments)
      .where(and(eq(announcementComments.id, commentId), eq(announcementComments.announcementId, annId)))
      .returning()
    if (!removed) throw notFound('Comment')
    await audit(req, 'Deleted announcement comment', removed.authorName)
    res.status(204).end()
  }),
)

async function saveAnnouncement(req: Request, id?: string) {
  const input = parse(announcementSchema, req.body)
  const [existing] = id ? await db().select().from(announcements).where(eq(announcements.id, id)) : []
  if (id && !existing) throw notFound('Announcement')
  const publishing = input.status === 'published' && existing?.status !== 'published'
  const imageUrl = input.imageUrl ? input.imageUrl : null
  const { allCompanies, ...fields } = input
  const company = companyOf(req)
  const values = {
    ...fields,
    company: allCompanies ? null : company,
    displayUntil: input.displayUntil ? input.displayUntil : null,
    imageUrl,
    imageMode: imageUrl ? input.imageMode : 'background',
    ...(publishing ? { publishedAt: new Date() } : {}),
  }

  const [doc] = existing
    ? await db().update(announcements).set(values).where(eq(announcements.id, existing.id)).returning()
    : await db()
        .insert(announcements)
        .values({ ...values, author: auth(req).name })
        .returning()

  if (publishing) {
    const audience = await db()
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          ne(employees.status, 'resigned'),
          allCompanies ? undefined : eq(employees.company, company),
          input.audience === 'all' ? undefined : eq(employees.department, input.audience),
        ),
      )
    await notify(
      audience.map((e) => e.id),
      { kind: 'announcement', title: `New announcement: ${input.category}`, body: input.title, link: `/app/announcements/${doc.id}` },
    )
  }
  await audit(req, input.status === 'published' ? 'Published announcement' : 'Saved announcement draft', input.title)
  return apayAnnouncement(doc)
}

apayRouter.post(
  '/announcements',
  requireAny('announcements.manage', 'payroll.process'),
  handler(async (req, res) => {
    const out = await saveAnnouncement(req)
    res.status(201)
    return out
  }),
)

apayRouter.put(
  '/announcements/:id',
  requireAny('announcements.manage', 'payroll.process'),
  handler((req) => saveAnnouncement(req, uuid(req.params.id, 'Announcement'))),
)

apayRouter.delete(
  '/announcements/:id',
  requireAny('announcements.manage', 'payroll.process'),
  handler(async (req, res) => {
    const id = uuid(req.params.id, 'Announcement')
    const [removed] = await db().delete(announcements).where(eq(announcements.id, id)).returning()
    if (!removed) throw notFound('Announcement')
    await audit(req, 'Deleted announcement', removed.title)
    res.status(204).end()
  }),
)

/* --------------------------------- Settings --------------------------------- */

const settingsSchema = z.object({
  companyName: z.string().trim().min(2).max(100),
  graceMinutes: z.coerce.number().int().min(0).max(60),
  roundLateTo: z.coerce.number().int().min(1).max(60),
  requireTwoStepApproval: z.boolean(),
  autoPublishToAzone: z.boolean(),
  emailPayslips: z.boolean().optional(),
  thirteenthMonthAuto: z.boolean().optional(),
})

apayRouter.get(
  '/settings',
  handler(() => getPayrollSettings()),
)

apayRouter.put(
  '/settings',
  requirePermission('settings.manage'),
  handler(async (req) => {
    // Cut-off schedule and pay frequency are fixed; only these rules are editable
    const input = parse(settingsSchema, req.body)
    const next = { ...(await getPayrollSettings()), ...input }
    await saveSetting('payroll', next)
    await audit(req, 'Updated payroll settings', 'Settings')
    return next
  }),
)

/* ------------------------------- Company profile ------------------------------- */

const profileSchema = z.object({
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().max(300).default(''),
  contact: z.string().trim().max(200).default(''),
  tin: z.string().trim().max(30).default(''),
  sss: z.string().trim().max(30).default(''),
  philhealth: z.string().trim().max(30).default(''),
  pagibig: z.string().trim().max(30).default(''),
})

/** The active company's letterhead and employer numbers (payslips, government reports) */
apayRouter.get(
  '/company-profile',
  handler((req) => getCompanyProfile(companyOf(req))),
)

apayRouter.put(
  '/company-profile',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const company = companyOf(req)
    const input = parse(profileSchema, req.body)
    await saveSetting(`company:${company}`, input)
    await updateCompany(company, { name: input.name })
    await audit(req, 'Updated company profile', input.name)
    return getCompanyProfile(company)
  }),
)

/* ---------------------------------- Holidays ---------------------------------- */

const holidaySchema = z.object({
  date: isoDay,
  name: z.string().trim().min(2).max(100),
  type: z.enum(['regular', 'special']),
})

/**
 * A holiday changes attendance and pay for its cut-off. Approved/released payrolls are locked, so their
 * dates can't change; a computed payroll goes back to draft so it's recomputed with the new calendar.
 */
async function reopenPeriodsCovering(dates: string[], tx: Tx) {
  // The calendar is shared, so every company's cut-off on that date is affected
  for (const date of new Set(dates)) {
    const covering = await tx
      .select({ id: payrollPeriods.id, label: payrollPeriods.label, status: payrollPeriods.status, company: payrollPeriods.company })
      .from(payrollPeriods)
      .where(and(lte(payrollPeriods.startDate, date), gte(payrollPeriods.endDate, date)))
    for (const p of covering) {
      if (p.status !== 'draft' && p.status !== 'computed') throw conflict(`${p.company}’s ${p.label} payroll is already ${p.status} — its holidays can’t be changed`)
      await reopenForAttendance(p.id, tx)
    }
  }
}

const apayHoliday = (h: typeof holidays.$inferSelect) => ({ date: h.date, name: h.name, type: h.type })

apayRouter.get(
  '/holidays',
  handler(async () => (await db().select().from(holidays).orderBy(asc(holidays.date))).map(apayHoliday)),
)

apayRouter.post(
  '/holidays',
  requirePermission('settings.manage'),
  handler(async (req, res) => {
    const input = parse(holidaySchema, req.body)
    const row = await db().transaction(async (tx) => {
      const [dup] = await tx.select().from(holidays).where(eq(holidays.date, input.date))
      if (dup) throw conflict(`${input.date} is already a holiday (${dup.name})`)
      await reopenPeriodsCovering([input.date], tx)
      const [created] = await tx.insert(holidays).values(input).returning()
      await audit(req, 'Added holiday', `${created.name} · ${created.date}`, tx)
      return created
    })
    res.status(201)
    return apayHoliday(row)
  }),
)

apayRouter.put(
  '/holidays/:date',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const date = parse(isoDay, req.params.date)
    const input = parse(holidaySchema, req.body)
    const row = await db().transaction(async (tx) => {
      const [cur] = await tx.select().from(holidays).where(eq(holidays.date, date))
      if (!cur) throw notFound('Holiday')
      if (input.date !== date) {
        const [dup] = await tx.select().from(holidays).where(eq(holidays.date, input.date))
        if (dup) throw conflict(`${input.date} is already a holiday (${dup.name})`)
      }
      if (input.date !== date || input.type !== cur.type) await reopenPeriodsCovering([date, input.date], tx)
      const [updated] = await tx.update(holidays).set(input).where(eq(holidays.date, date)).returning()
      await audit(req, 'Updated holiday', `${updated.name} · ${updated.date}`, tx)
      return updated
    })
    return apayHoliday(row)
  }),
)

apayRouter.delete(
  '/holidays/:date',
  requirePermission('settings.manage'),
  handler(async (req, res) => {
    const date = parse(isoDay, req.params.date)
    await db().transaction(async (tx) => {
      const [cur] = await tx.select().from(holidays).where(eq(holidays.date, date))
      if (!cur) throw notFound('Holiday')
      await reopenPeriodsCovering([date], tx)
      await tx.delete(holidays).where(eq(holidays.date, date))
      await audit(req, 'Removed holiday', `${cur.name} · ${cur.date}`, tx)
    })
    res.status(204).end()
  }),
)

/** Add the proclaimed nationwide holidays APAY ships with. Dates already in the calendar (incl. HR's edits) are kept. */
apayRouter.post(
  '/holidays/load-official',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const added = await db().transaction(async (tx) => {
      const existing = new Set((await tx.select({ date: holidays.date }).from(holidays)).map((h) => h.date))
      const missing = OFFICIAL_HOLIDAYS.filter((h) => !existing.has(h.date))
      if (!missing.length) return 0
      // Locked cut-offs keep their numbers: skip holidays that fall inside them
      const locked = await tx
        .select({ start: payrollPeriods.startDate, end: payrollPeriods.endDate })
        .from(payrollPeriods)
        .where(inArray(payrollPeriods.status, ['review', 'approved', 'released']))
      const addable = missing.filter((h) => !locked.some((p) => p.start <= h.date && h.date <= p.end))
      if (!addable.length) return 0
      await reopenPeriodsCovering(
        addable.map((h) => h.date),
        tx,
      )
      await tx.insert(holidays).values(addable)
      await audit(req, 'Loaded official holidays', `${addable.length} dates`, tx)
      return addable.length
    })
    return { added }
  }),
)

/* ----------------------------------- Shifts ----------------------------------- */

const clockMinutes = z.number().int().min(0).max(1439)
const shiftSchema = z
  .object({
    code: z.string().trim().toUpperCase().min(1).max(12).regex(/^[A-Z0-9_-]+$/, 'Letters, numbers, - or _ only'),
    name: z.string().trim().min(2).max(60),
    startMinutes: clockMinutes,
    endMinutes: clockMinutes,
    breakMinutes: z.number().int().min(0).max(240),
    restDays: z.array(z.number().int().min(0).max(6)).max(6),
    active: z.boolean().default(true),
  })
  .refine((s) => s.startMinutes !== s.endMinutes, { message: 'Start and end can’t be the same', path: ['endMinutes'] })
  .refine((s) => ((s.endMinutes - s.startMinutes + 1440) % 1440) > s.breakMinutes, { message: 'The break is longer than the shift', path: ['breakMinutes'] })

const apayShift = (s: typeof shifts.$inferSelect, assigned = 0) => ({
  id: s.id,
  code: s.code,
  name: s.name,
  startMinutes: s.startMinutes,
  endMinutes: s.endMinutes,
  breakMinutes: s.breakMinutes,
  restDays: [...s.restDays].sort(),
  active: s.active,
  employees: assigned,
})

apayRouter.get(
  '/shifts',
  handler(async (req) => {
    const [rows, counts] = await Promise.all([
      db().select().from(shifts).orderBy(asc(shifts.code)),
      db()
        .select({ shiftId: employees.shiftId, n: sql<number>`count(*)::int` })
        .from(employees)
        .where(and(ne(employees.status, 'resigned'), eq(employees.company, companyOf(req))))
        .groupBy(employees.shiftId),
    ])
    const by = new Map(counts.map((c) => [c.shiftId, c.n]))
    return rows.map((s) => apayShift(s, by.get(s.id) ?? 0))
  }),
)

apayRouter.post(
  '/shifts',
  requirePermission('settings.manage'),
  handler(async (req, res) => {
    const input = parse(shiftSchema, req.body)
    const [dup] = await db().select({ id: shifts.id }).from(shifts).where(eq(shifts.code, input.code))
    if (dup) throw conflict(`Shift code ${input.code} is already used`)
    const [row] = await db().insert(shifts).values(input).returning()
    await audit(req, 'Added shift', `${row.code} · ${row.name}`)
    res.status(201)
    return apayShift(row)
  }),
)

apayRouter.put(
  '/shifts/:id',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Shift')
    const input = parse(shiftSchema, req.body)
    const [dup] = await db()
      .select({ id: shifts.id })
      .from(shifts)
      .where(and(eq(shifts.code, input.code), ne(shifts.id, id)))
    if (dup) throw conflict(`Shift code ${input.code} is already used`)
    const [row] = await db().update(shifts).set(input).where(eq(shifts.id, id)).returning()
    if (!row) throw notFound('Shift')
    await audit(req, 'Updated shift', `${row.code} · ${row.name}`)
    return apayShift(row)
  }),
)

apayRouter.delete(
  '/shifts/:id',
  requirePermission('settings.manage'),
  handler(async (req, res) => {
    const id = uuid(req.params.id, 'Shift')
    const [used] = await db().select({ id: employees.id }).from(employees).where(eq(employees.shiftId, id)).limit(1)
    if (used) throw conflict('Employees are still assigned to this shift — move them first, or mark it inactive')
    const [row] = await db().delete(shifts).where(eq(shifts.id, id)).returning()
    if (!row) throw notFound('Shift')
    await audit(req, 'Deleted shift', `${row.code} · ${row.name}`)
    res.status(204).end()
  }),
)

/* ----------------------------------- Audit ----------------------------------- */

apayRouter.get(
  '/audit',
  requirePermission('settings.manage'),
  handler(async (req) =>
    (
      await db()
        .select()
        .from(auditLog)
        .where(or(eq(auditLog.company, companyOf(req)), isNull(auditLog.company)))
        .orderBy(desc(auditLog.createdAt))
        .limit(100)
    ).map(apayAudit),
  ),
)

/* Phase 2B: one-time entries, VL conversion, 13th month, final pay */
apayRouter.use(specialPayRouter)

/* Phase 4: reports */
apayRouter.use(reportsRouter)

/* Phase 5: shipping */
apayRouter.use(shippingRouter)

/* Phase 6: platform (access rights, privacy, devices, geo-fencing, backup, applicants) */
apayRouter.use(platformRouter)

/* Trainees: apprentices and interns / OJT (profile + attendance, no payroll) */
apayRouter.use(traineesRouter)
