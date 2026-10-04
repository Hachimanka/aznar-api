import { and, asc, between, eq, gte, inArray, lte, ne } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { attendance, attendanceOverrides, employees, leaves, overtime, payrollPeriods } from '../db/schema.js'
import { eachDay, isWeekend, manilaDate, manilaInstant, manilaMinutes } from '../lib/dates.js'
import type { OvertimeKind } from '../lib/payroll.js'
import { getHolidays, getPayrollSettings } from './core.js'

export type DayStatus = 'present' | 'late' | 'absent' | 'leave' | 'rest' | 'holiday'

type AttendanceRecord = {
  timeIn: Date | null
  breakOut: Date | null
  breakIn: Date | null
  timeOut: Date | null
}

type LeaveLite = { startDate: string; endDate: string; paid: boolean }

/** Minutes late after the grace period (0 if within grace). */
export function lateMinutes(timeIn: Date, shiftStart: number, grace: number) {
  const late = manilaMinutes(timeIn) - shiftStart
  return late > grace ? late : 0
}

export function hoursWorked(r: AttendanceRecord) {
  if (!r.timeIn || !r.timeOut) return 0
  const breakMs = r.breakOut && r.breakIn ? r.breakIn.getTime() - r.breakOut.getTime() : 60 * 60 * 1000
  return Math.max(0, Math.round(((r.timeOut.getTime() - r.timeIn.getTime() - breakMs) / 36e5) * 10) / 10)
}

const coveredBy = (day: string, list: LeaveLite[]) => list.find((l) => l.startDate <= day && day <= l.endDate)
const overlapping = (start: string, end: string) => and(lte(leaves.startDate, end), gte(leaves.endDate, start))

/** Day-by-day records for one employee (AZONE DTR). Only days up to today. */
export async function employeeDays(employeeId: string, start: string, end: string) {
  const today = manilaDate()
  const last = end < today ? end : today
  if (start > last) return []
  const [records, approved, holidays, settings] = await Promise.all([
    db()
      .select()
      .from(attendance)
      .where(and(eq(attendance.employeeId, employeeId), between(attendance.date, start, last))),
    db()
      .select()
      .from(leaves)
      .where(and(eq(leaves.employeeId, employeeId), eq(leaves.status, 'approved'), overlapping(start, last))),
    getHolidays(),
    getPayrollSettings(),
  ])
  const byDate = new Map(records.map((r) => [r.date, r]))

  return eachDay(start, last).map((date) => {
    const r = byDate.get(date)
    let status: DayStatus
    if (r?.timeIn) status = lateMinutes(r.timeIn, settings.shiftStartMinutes, settings.graceMinutes) ? 'late' : 'present'
    else if (coveredBy(date, approved)) status = 'leave'
    else if (holidays.has(date)) status = 'holiday'
    else if (isWeekend(date)) status = 'rest'
    else status = 'absent'
    return {
      date,
      timeIn: r?.timeIn ?? null,
      breakOut: r?.breakOut ?? null,
      breakIn: r?.breakIn ?? null,
      timeOut: r?.timeOut ?? null,
      status,
      hoursWorked: r ? hoursWorked(r) : 0,
    }
  })
}

export type PeriodAttendance = {
  workingDays: number
  daysPresent: number
  absentDays: number
  lateMinutes: number
  paidLeaveDays: number
  unpaidLeaveDays: number
  overtime: { kind: OvertimeKind; hours: number }[]
  overtimeHours: number
  /** How many of daysPresent are working days that haven't happened yet (assumed present; 0 once the cut-off is over) */
  upcomingDays: number
  /** Where the day counts came from: daily records, or HR's edit/upload for this cut-off */
  source: 'dtr' | 'manual' | 'upload'
}

/**
 * Attendance summary per employee for a cut-off — the payroll input.
 * Working days still in the future count as present (payroll is often prepared before the cut-off ends);
 * `upcomingDays` says how many, so screens can show them apart from days actually worked.
 */
export async function periodAttendance(employeeIds: string[], start: string, end: string, q: Exec = db()) {
  const out = new Map<string, PeriodAttendance>()
  if (!employeeIds.length) return out
  const today = manilaDate()
  const [records, approved, ot, holidays, settings] = await Promise.all([
    q
      .select()
      .from(attendance)
      .where(and(inArray(attendance.employeeId, employeeIds), between(attendance.date, start, end))),
    q
      .select()
      .from(leaves)
      .where(and(inArray(leaves.employeeId, employeeIds), eq(leaves.status, 'approved'), overlapping(start, end))),
    q
      .select()
      .from(overtime)
      .where(and(inArray(overtime.employeeId, employeeIds), eq(overtime.status, 'approved'), between(overtime.date, start, end))),
    getHolidays(q),
    getPayrollSettings(q),
  ])
  const workdays = eachDay(start, end).filter((d) => !isWeekend(d) && !holidays.has(d))
  const byKey = new Map(records.map((r) => [`${r.employeeId}|${r.date}`, r]))

  for (const id of employeeIds) {
    const mine = approved.filter((l) => l.employeeId === id)
    const s: PeriodAttendance = {
      workingDays: workdays.length,
      daysPresent: 0,
      absentDays: 0,
      lateMinutes: 0,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
      overtime: [],
      overtimeHours: 0,
      upcomingDays: 0,
      source: 'dtr',
    }
    for (const day of workdays) {
      const leave = coveredBy(day, mine)
      const r = byKey.get(`${id}|${day}`)
      if (leave) leave.paid ? s.paidLeaveDays++ : s.unpaidLeaveDays++
      else if (r?.timeIn) {
        s.daysPresent++
        s.lateMinutes += lateMinutes(r.timeIn, settings.shiftStartMinutes, settings.graceMinutes)
      } else if (day < today) s.absentDays++
      else {
        s.daysPresent++
        s.upcomingDays++
      }
    }
    const byKind = new Map<OvertimeKind, number>()
    for (const o of ot.filter((o) => o.employeeId === id)) byKind.set(o.kind, (byKind.get(o.kind) ?? 0) + o.hours)
    s.overtime = [...byKind].map(([kind, hours]) => ({ kind, hours }))
    s.overtimeHours = s.overtime.reduce((t, o) => t + o.hours, 0)
    out.set(id, s)
  }
  return out
}

/**
 * The cut-off summary payroll actually uses: DTR-derived, with HR's edited/uploaded rows taking precedence.
 * Overtime always comes from approved filings — it carries per-kind multipliers an override can't express.
 */
export async function cutoffAttendance(period: { id: string; startDate: string; endDate: string }, employeeIds: string[], q: Exec = db()) {
  const [summary, overrides] = await Promise.all([
    periodAttendance(employeeIds, period.startDate, period.endDate, q),
    employeeIds.length ? q.select().from(attendanceOverrides).where(eq(attendanceOverrides.periodId, period.id)) : Promise.resolve([]),
  ])
  for (const o of overrides) {
    const s = summary.get(o.employeeId)
    if (!s) continue
    s.daysPresent = o.daysPresent
    s.absentDays = o.absentDays
    s.lateMinutes = o.lateMinutes
    s.paidLeaveDays = o.paidLeaveDays
    s.unpaidLeaveDays = o.unpaidLeaveDays
    s.source = o.source
    s.upcomingDays = 0 // HR entered these totals for the whole cut-off
  }
  return summary
}

/* ------------------------------ HR daily time records ------------------------------ */

/** 'HH:mm' wall-clock time in Manila, or null. */
export function manilaClock(d: Date | null) {
  if (!d) return null
  const m = manilaMinutes(d)
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

export type Punches = { timeIn: string | null; breakOut: string | null; breakIn: string | null; timeOut: string | null }
export const punchKeys = ['timeIn', 'breakOut', 'breakIn', 'timeOut'] as const

/**
 * Turn typed 'HH:mm' punches for a day into instants. Punches must run in order; a later punch that is
 * earlier on the clock is taken as past midnight (night shift). Returns an error message instead when invalid.
 */
export function punchInstants(date: string, p: Punches): { ok: true; value: Record<(typeof punchKeys)[number], Date | null> } | { ok: false; error: string } {
  const filled = punchKeys.filter((k) => p[k])
  if (!filled.length) return { ok: true, value: { timeIn: null, breakOut: null, breakIn: null, timeOut: null } }
  if (!p.timeIn) return { ok: false, error: 'Time in is required when other times are entered' }
  if (!!p.breakOut !== !!p.breakIn) return { ok: false, error: 'Enter both break out and break in, or neither' }
  const value = { timeIn: null, breakOut: null, breakIn: null, timeOut: null } as Record<(typeof punchKeys)[number], Date | null>
  let dayOffset = 0
  let first = -1
  let prev = -1
  for (const k of punchKeys) {
    const t = p[k]
    if (!t) continue
    const [h, m] = t.split(':').map(Number)
    let minutes = h * 60 + m + dayOffset
    if (minutes <= prev) {
      // Only one midnight crossing is possible within a shift
      if (dayOffset) return { ok: false, error: 'Times must be in order: time in → break out → break in → time out' }
      dayOffset = 24 * 60
      minutes += dayOffset
    }
    if (first < 0) first = minutes
    prev = minutes
    value[k] = manilaInstant(date, 0, minutes)
  }
  if (prev - first >= 24 * 60) return { ok: false, error: 'A shift can’t be 24 hours or longer' }
  return { ok: true, value }
}

export type DailyStatus = DayStatus | 'pending'

/** Every active employee's time record for one day, with the status payroll will see. */
export async function dailyAttendance(date: string, q: Exec = db()) {
  const today = manilaDate()
  const [staff, records, approved, holidays, settings] = await Promise.all([
    q
      .select()
      .from(employees)
      .where(and(ne(employees.status, 'resigned'), lte(employees.hireDate, date)))
      .orderBy(asc(employees.lastName)),
    q.select().from(attendance).where(eq(attendance.date, date)),
    q
      .select()
      .from(leaves)
      .where(and(eq(leaves.status, 'approved'), lte(leaves.startDate, date), gte(leaves.endDate, date))),
    getHolidays(q),
    getPayrollSettings(q),
  ])
  const [period] = await q.select().from(payrollPeriods).where(and(lte(payrollPeriods.startDate, date), gte(payrollPeriods.endDate, date)))
  const overridden = period
    ? new Set((await q.select({ id: attendanceOverrides.employeeId }).from(attendanceOverrides).where(eq(attendanceOverrides.periodId, period.id))).map((o) => o.id))
    : new Set<string>()
  const byEmployee = new Map(records.map((r) => [r.employeeId, r]))
  const start = settings.shiftStartMinutes
  const clock = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

  return {
    date,
    holiday: holidays.has(date),
    weekend: isWeekend(date),
    // Regular 9-hour shift with a 1-hour lunch, for the "fill blanks" shortcut
    shift: { timeIn: clock(start), breakOut: clock(start + 4 * 60), breakIn: clock(start + 5 * 60), timeOut: clock(start + 9 * 60) },
    period: period ? { id: period.id, label: period.label, status: period.status } : null,
    rows: staff.map((e) => {
      const r = byEmployee.get(e.id)
      const late = r?.timeIn ? lateMinutes(r.timeIn, settings.shiftStartMinutes, settings.graceMinutes) : 0
      let status: DailyStatus
      if (r?.timeIn) status = late ? 'late' : 'present'
      else if (approved.some((l) => l.employeeId === e.id)) status = 'leave'
      else if (holidays.has(date)) status = 'holiday'
      else if (isWeekend(date)) status = 'rest'
      else status = date < today ? 'absent' : 'pending'
      return {
        employeeId: e.id,
        employeeNo: e.employeeNo,
        name: `${e.firstName} ${e.lastName}`,
        department: e.department,
        timeIn: manilaClock(r?.timeIn ?? null),
        breakOut: manilaClock(r?.breakOut ?? null),
        breakIn: manilaClock(r?.breakIn ?? null),
        timeOut: manilaClock(r?.timeOut ?? null),
        source: r?.source ?? null,
        status,
        lateMinutes: late,
        hoursWorked: r ? hoursWorked(r) : 0,
        cutoffOverridden: overridden.has(e.id),
      }
    }),
  }
}
