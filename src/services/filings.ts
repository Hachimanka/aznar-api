import { and, eq, gte, inArray, lte } from 'drizzle-orm'
import { z } from 'zod'
import type { Exec, Tx } from '../db/index.js'
import { attendance, employees, employeeRequests, overtime, payrollPeriods } from '../db/schema.js'
import { badRequest, conflict, isoDay } from '../lib/http.js'
import { addDays, eachDay, manilaDate } from '../lib/dates.js'
import { reopenForAttendance } from './payroll.js'
import { manilaClock, punchInstants, type Punches } from './attendance.js'
import { dayType, employeeShifts, getHolidays } from './schedule.js'
import type { DayType, OvertimeKind } from '../lib/payroll.js'

/**
 * Time filings (checklist #73–77). Each kind has structured `data`; approving one changes attendance or pay:
 * - dtr_discrepancy / no_dtr: the corrected / missing time record is written for that day
 * - undertime: recorded as excused (undertime is always deducted — no work, no pay; this documents the reason)
 * - official_business: each covered workday counts as present, with no late or undertime
 * - overtime: approved hours (beyond 8) are paid at the rate of that day
 * Filings for a date inside a payroll that's under review, approved or released are refused.
 */

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour)')
const optClock = z.union([clock, z.null()]).default(null)

const punches = z.object({ date: isoDay, timeIn: clock, breakOut: optClock, breakIn: optClock, timeOut: clock })

export const filingSchemas = {
  dtr_discrepancy: punches,
  no_dtr: punches,
  undertime: z.object({ date: isoDay, timeOut: clock }),
  official_business: z
    .object({ startDate: isoDay, endDate: isoDay, timeFrom: optClock, timeTo: optClock, location: z.string().trim().min(2).max(200) })
    .refine((v) => v.endDate >= v.startDate, { message: 'End date must be on or after the start date', path: ['endDate'] })
    .refine((v) => eachDay(v.startDate, v.endDate).length <= 31, { message: 'At most 31 days per filing', path: ['endDate'] })
    .refine((v) => !!v.timeFrom === !!v.timeTo, { message: 'Enter both times, or neither for whole days', path: ['timeTo'] }),
  overtime: z.object({ date: isoDay, hours: z.number().min(0.5).max(16).multipleOf(0.5, 'Use whole or half hours') }),
} as const

export type FilingKind = keyof typeof filingSchemas
export const filingKinds = Object.keys(filingSchemas) as FilingKind[]
export const isFilingKind = (k: string): k is FilingKind => k in filingSchemas
/** Kinds whose data is required (overtime data is optional: older AZONE builds send free text) */
export const structuredKinds: FilingKind[] = ['dtr_discrepancy', 'no_dtr', 'undertime', 'official_business']

export const filingTitles: Record<Exclude<FilingKind, 'overtime'>, string> = {
  dtr_discrepancy: 'DTR Discrepancy',
  no_dtr: 'No DTR',
  undertime: 'Undertime',
  official_business: 'Official Business',
}

export type FilingData = Record<string, unknown>

/** Validate a filing's data; returns it with the dates it covers. */
export function parseFiling(kind: FilingKind, data: unknown) {
  const result = filingSchemas[kind].safeParse(data)
  if (!result.success) throw badRequest(result.error.issues.map((i) => `${i.path.join('.') || 'data'}: ${i.message}`).join('; '))
  const v = result.data as FilingData
  const startDate = (v.startDate ?? v.date) as string
  const endDate = (v.endDate ?? v.date) as string
  if (kind === 'dtr_discrepancy' || kind === 'no_dtr') {
    const p = punchInstants(startDate, v as unknown as Punches)
    if (!p.ok) throw badRequest(p.error)
  }
  const today = manilaDate()
  // Time records and undertime describe days that already happened; official business may be planned ahead
  if (kind !== 'official_business' && kind !== 'overtime' && startDate > today) throw badRequest('This can’t be filed for a future date')
  return { data: v, startDate, endDate }
}

/** The employee's company: its payroll periods are the ones their dates fall in. */
const companyOfEmployee = (employeeId: string, tx: Tx) => tx.select({ company: employees.company }).from(employees).where(eq(employees.id, employeeId))

/** Refuse dates inside the employee's company payroll that's under review, approved or released. */
export async function assertDatesOpen(employeeId: string, startDate: string, endDate: string, tx: Tx) {
  const locked = await tx
    .select({ label: payrollPeriods.label, status: payrollPeriods.status })
    .from(payrollPeriods)
    .where(
      and(
        inArray(payrollPeriods.company, companyOfEmployee(employeeId, tx)),
        lte(payrollPeriods.startDate, endDate),
        gte(payrollPeriods.endDate, startDate),
        inArray(payrollPeriods.status, ['review', 'approved', 'released']),
      ),
    )
  if (locked.length) throw conflict(`The ${locked[0].label} payroll is already ${locked[0].status} — filings for those dates are closed`)
}

/** The filing can't be on a date before the employee was hired. */
export async function assertEmployed(employeeId: string, startDate: string, tx: Tx) {
  const [e] = await tx.select({ hireDate: employees.hireDate }).from(employees).where(eq(employees.id, employeeId))
  if (e && startDate < e.hireDate) throw badRequest('That date is before the employee was hired')
}

/** Send every computed cut-off of the employee's company covering these dates back to draft (throws if one is locked). */
async function reopenRange(employeeId: string, startDate: string, endDate: string, tx: Tx) {
  const periods = await tx
    .select({ id: payrollPeriods.id })
    .from(payrollPeriods)
    .where(and(inArray(payrollPeriods.company, companyOfEmployee(employeeId, tx)), lte(payrollPeriods.startDate, endDate), gte(payrollPeriods.endDate, startDate)))
  for (const p of periods) await reopenForAttendance(p.id, tx)
}

const kindOfDay: Record<DayType, OvertimeKind> = {
  ordinary: 'regular',
  rest: 'restDay',
  special: 'specialHoliday',
  special_rest: 'specialHoliday',
  regular: 'regularHoliday',
  regular_rest: 'regularHoliday',
}

/** The overtime kind label for a date, from the calendar and the employee's shift. */
export async function overtimeKindFor(employeeId: string, date: string, tx: Tx): Promise<OvertimeKind> {
  const [holidays, shifts] = await Promise.all([getHolidays(tx), employeeShifts([employeeId], tx)])
  return kindOfDay[dayType(date, shifts.get(employeeId)!, holidays)]
}

type Request = typeof employeeRequests.$inferSelect

/**
 * Apply an approved filing. Returns a short description for the audit trail and the employee's notification.
 * Runs inside the approval transaction.
 */
export async function applyFiling(r: Request, actor: { name: string }, tx: Tx, overtimeInput?: { date: string; hours: number; kind?: OvertimeKind }) {
  const d = (r.data ?? {}) as FilingData
  switch (r.kind) {
    case 'dtr_discrepancy':
    case 'no_dtr': {
      const date = d.date as string
      const p = punchInstants(date, d as unknown as Punches)
      if (!p.ok) throw badRequest(p.error)
      await reopenRange(r.employeeId, date, date, tx)
      const [before] = await tx
        .select()
        .from(attendance)
        .where(and(eq(attendance.employeeId, r.employeeId), eq(attendance.date, date)))
      await tx
        .insert(attendance)
        .values({ employeeId: r.employeeId, date, ...p.value, source: 'manual' })
        .onConflictDoUpdate({ target: [attendance.employeeId, attendance.date], set: { ...p.value, source: 'manual' } })
      const was = before?.timeIn ? `was ${manilaClock(before.timeIn)}–${manilaClock(before.timeOut) ?? '?'}` : 'no record before'
      return { summary: `time record for ${date} set to ${d.timeIn}–${d.timeOut} (${was})`, note: `Your time record for ${date} was updated.` }
    }
    case 'undertime':
      return { summary: `excused undertime on ${d.date as string} (left ${d.timeOut as string})`, note: 'Your undertime was approved as excused. Undertime hours are unpaid.' }
    case 'official_business': {
      await reopenRange(r.employeeId, r.startDate!, r.endDate!, tx)
      const range = r.startDate === r.endDate ? r.startDate : `${r.startDate} to ${r.endDate}`
      return { summary: `official business ${range} · ${d.location as string}`, note: `Your official business on ${range} counts as time worked.` }
    }
    case 'overtime': {
      const date = overtimeInput?.date ?? (d.date as string | undefined)
      const hours = overtimeInput?.hours ?? (d.hours as number | undefined)
      if (!date || !hours) throw badRequest('Enter the overtime date, hours and type to approve it')
      if (date > manilaDate()) throw badRequest('Overtime can’t be approved for a future date')
      await reopenRange(r.employeeId, date, date, tx)
      const kind = overtimeInput?.kind ?? (await overtimeKindFor(r.employeeId, date, tx))
      const [created] = await tx
        .insert(overtime)
        .values({ employeeId: r.employeeId, date, hours, kind, reason: r.details, status: 'approved', decidedBy: actor.name, requestId: r.id })
        .returning()
      return {
        summary: `${hours} overtime hour${hours === 1 ? '' : 's'} on ${date}`,
        note: `${hours} overtime hour${hours === 1 ? '' : 's'} on ${date} will be paid in that cut-off.`,
        overtime: created,
      }
    }
    default:
      return { summary: '', note: '' }
  }
}

/** Approved official-business days per employee in a date range. */
export async function officialBusinessDays(employeeIds: string[], start: string, end: string, tx: Exec) {
  const out = new Map<string, Set<string>>()
  if (!employeeIds.length) return out
  const rows = await tx
    .select({ employeeId: employeeRequests.employeeId, startDate: employeeRequests.startDate, endDate: employeeRequests.endDate })
    .from(employeeRequests)
    .where(
      and(
        inArray(employeeRequests.employeeId, employeeIds),
        eq(employeeRequests.kind, 'official_business'),
        eq(employeeRequests.status, 'approved'),
        lte(employeeRequests.startDate, end),
        gte(employeeRequests.endDate, start),
      ),
    )
  for (const r of rows) {
    if (!r.startDate || !r.endDate) continue
    const set = out.get(r.employeeId) ?? new Set<string>()
    for (let d = r.startDate > start ? r.startDate : start; d <= r.endDate && d <= end; d = addDays(d, 1)) set.add(d)
    out.set(r.employeeId, set)
  }
  return out
}
