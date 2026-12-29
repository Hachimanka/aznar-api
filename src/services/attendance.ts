import { and, asc, between, eq, gte, inArray, lte, ne } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { attendance, attendanceOverrides, employees, holidays as holidaysTable, leaves, overtime, payrollPeriods, type Company } from '../db/schema.js'
import { eachDay, lastDayOfMonth, manilaDate, manilaInstant, manilaMinutes } from '../lib/dates.js'
import { HOURS_PER_DAY, type DayType, type OvertimeKind } from '../lib/payroll.js'
import { getPayrollSettings } from './core.js'
import { dayType, employeeShifts, getHolidays, isRestDay, isWorkday, nightHours, type Shift } from './schedule.js'
import { officialBusinessDays } from './filings.js'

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

/** Minutes left before the shift ended (0 when the time out is missing or on/after the shift end). */
export function undertimeMinutes(date: string, timeOut: Date | null, shift: Pick<Shift, 'startMinutes' | 'endMinutes'>) {
  if (!timeOut) return 0
  const span = (shift.endMinutes - shift.startMinutes + 1440) % 1440
  const end = manilaInstant(date, 0, shift.startMinutes + span).getTime()
  return Math.max(0, Math.round((end - timeOut.getTime()) / 60000))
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
  const shift = (await employeeShifts([employeeId], db(), settings)).get(employeeId)!
  const ob = (await officialBusinessDays([employeeId], start, last, db())).get(employeeId) ?? new Set<string>()
  const byDate = new Map(records.map((r) => [r.date, r]))

  return eachDay(start, last).map((date) => {
    const r = byDate.get(date)
    let status: DayStatus
    if (ob.has(date) && isWorkday(date, shift, holidays)) status = 'present'
    else if (r?.timeIn) status = isWorkday(date, shift, holidays) && lateMinutes(r.timeIn, shift.startMinutes, settings.graceMinutes) ? 'late' : 'present'
    else if (coveredBy(date, approved)) status = 'leave'
    else if (holidays.has(date)) status = 'holiday'
    else if (isRestDay(date, shift)) status = 'rest'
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
  /** Minutes left before shift end on workdays (always deducted; an undertime filing only excuses it) */
  undertimeMinutes: number
  /** Workdays covered by approved official business */
  officialBusinessDays: number
  paidLeaveDays: number
  unpaidLeaveDays: number
  /** Approved overtime; `day` is the date's actual type for this employee (sets the rate) */
  overtime: { kind: OvertimeKind; hours: number; day: DayType }[]
  overtimeHours: number
  /** First 8 hours worked per rest day / holiday, by day type (from the time records) */
  dayWork: { type: Exclude<DayType, 'ordinary'>; hours: number }[]
  /** Hours worked 10 PM - 6 AM across the cut-off */
  nightHours: number
  /** Regular holidays on a workday that weren't worked (daily-paid employees are paid for these) */
  unworkedRegularHolidays: number
  /** How many of daysPresent are working days that haven't happened yet (assumed present; 0 once the cut-off is over) */
  upcomingDays: number
  /** Where the day counts came from: daily records, or HR's edit/upload for this cut-off */
  source: 'dtr' | 'manual' | 'upload'
  /** Day-level detail for attendance reports (DTR-derived only) */
  lateDays?: number
  undertimeDays?: number
  absentDates?: string[]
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
  const shifts = await employeeShifts(employeeIds, q, settings)
  const obDays = await officialBusinessDays(employeeIds, start, end, q)
  const days = eachDay(start, end)
  const byKey = new Map(records.map((r) => [`${r.employeeId}|${r.date}`, r]))

  for (const id of employeeIds) {
    const shift = shifts.get(id)!
    const workdays = days.filter((d) => isWorkday(d, shift, holidays))
    const mine = approved.filter((l) => l.employeeId === id)
    const s: PeriodAttendance = {
      workingDays: workdays.length,
      daysPresent: 0,
      absentDays: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      officialBusinessDays: 0,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
      overtime: [],
      overtimeHours: 0,
      dayWork: [],
      nightHours: 0,
      unworkedRegularHolidays: 0,
      upcomingDays: 0,
      source: 'dtr',
      lateDays: 0,
      undertimeDays: 0,
      absentDates: [],
    }
    for (const day of workdays) {
      const leave = coveredBy(day, mine)
      const r = byKey.get(`${id}|${day}`)
      if (leave) leave.paid ? s.paidLeaveDays++ : s.unpaidLeaveDays++
      else if (obDays.get(id)?.has(day)) {
        // Official business counts as a day worked, without late or undertime
        s.daysPresent++
        s.officialBusinessDays++
      } else if (r?.timeIn) {
        s.daysPresent++
        const late = lateMinutes(r.timeIn, shift.startMinutes, settings.graceMinutes)
        const under = undertimeMinutes(day, r.timeOut, shift)
        s.lateMinutes += late
        s.undertimeMinutes += under
        if (late) s.lateDays!++
        if (under) s.undertimeDays!++
      } else if (day < today) {
        s.absentDays++
        s.absentDates!.push(day)
      } else {
        s.daysPresent++
        s.upcomingDays++
      }
    }
    // Rest-day / holiday work (first 8 hours a day) and night hours, from the time records
    const byType = new Map<Exclude<DayType, 'ordinary'>, number>()
    for (const day of days) {
      const r = byKey.get(`${id}|${day}`)
      const type = dayType(day, shift, holidays)
      if (r?.timeIn && r.timeOut) {
        s.nightHours += nightHours(day, r)
        if (type !== 'ordinary') byType.set(type, (byType.get(type) ?? 0) + Math.min(hoursWorked(r), HOURS_PER_DAY))
      } else if (type === 'regular') s.unworkedRegularHolidays++
    }
    s.dayWork = [...byType].map(([type, hours]) => ({ type, hours: Math.round(hours * 100) / 100 }))
    s.nightHours = Math.round(s.nightHours * 100) / 100

    // Overtime is paid at the rate of the day it was worked (a filing's kind is only the fallback label)
    const byKind = new Map<string, { kind: OvertimeKind; day: DayType; hours: number }>()
    for (const o of ot.filter((o) => o.employeeId === id)) {
      const day = dayType(o.date, shift, holidays)
      const k = `${o.kind}|${day}`
      const cur = byKind.get(k) ?? { kind: o.kind, day, hours: 0 }
      cur.hours += o.hours
      byKind.set(k, cur)
    }
    s.overtime = [...byKind.values()]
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
    s.undertimeMinutes = 0 // HR's late total covers the whole cut-off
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

const weekendOf = (date: string) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())

/** Every active employee's time record for one day, with the status payroll will see. */
export async function dailyAttendance(date: string, company: Company, q: Exec = db()) {
  const today = manilaDate()
  const [staff, records, approved, holidays, settings] = await Promise.all([
    q
      .select()
      .from(employees)
      .where(and(eq(employees.company, company), ne(employees.status, 'resigned'), lte(employees.hireDate, date)))
      .orderBy(asc(employees.lastName)),
    q.select().from(attendance).where(eq(attendance.date, date)),
    q
      .select()
      .from(leaves)
      .where(and(eq(leaves.status, 'approved'), lte(leaves.startDate, date), gte(leaves.endDate, date))),
    getHolidays(q),
    getPayrollSettings(q),
  ])
  const [period] = await q
    .select()
    .from(payrollPeriods)
    .where(and(eq(payrollPeriods.company, company), lte(payrollPeriods.startDate, date), gte(payrollPeriods.endDate, date)))
  const overridden = period
    ? new Set((await q.select({ id: attendanceOverrides.employeeId }).from(attendanceOverrides).where(eq(attendanceOverrides.periodId, period.id))).map((o) => o.id))
    : new Set<string>()
  const byEmployee = new Map(records.map((r) => [r.employeeId, r]))
  const shifts = await employeeShifts(
    staff.map((e) => e.id),
    q,
    settings,
  )
  const ob = await officialBusinessDays(
    staff.map((e) => e.id),
    date,
    date,
    q,
  )
  const start = settings.shiftStartMinutes
  const clock = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

  return {
    date,
    holiday: holidays.has(date),
    holidayType: holidays.get(date) ?? null,
    weekend: weekendOf(date),
    // Regular 9-hour shift with a 1-hour lunch, for the "fill blanks" shortcut
    shift: { timeIn: clock(start), breakOut: clock(start + 4 * 60), breakIn: clock(start + 5 * 60), timeOut: clock(start + 9 * 60) },
    period: period ? { id: period.id, label: period.label, status: period.status } : null,
    rows: staff.map((e) => {
      const r = byEmployee.get(e.id)
      const shift = shifts.get(e.id)!
      const onOb = !!ob.get(e.id)?.has(date) && isWorkday(date, shift, holidays)
      const workday = isWorkday(date, shift, holidays)
      const late = r?.timeIn && workday && !onOb ? lateMinutes(r.timeIn, shift.startMinutes, settings.graceMinutes) : 0
      const under = r?.timeIn && workday && !onOb ? undertimeMinutes(date, r.timeOut, shift) : 0
      let status: DailyStatus
      if (onOb) status = 'present'
      else if (r?.timeIn) status = late ? 'late' : 'present'
      else if (approved.some((l) => l.employeeId === e.id)) status = 'leave'
      else if (holidays.has(date)) status = 'holiday'
      else if (isRestDay(date, shift)) status = 'rest'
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
        /** Where each AZONE punch was made (geo-tagging) */
        geo: r?.geo ?? null,
        status,
        lateMinutes: late,
        undertimeMinutes: under,
        /** Covered by approved official business (counts as present) */
        officialBusiness: onOb,
        hoursWorked: r ? hoursWorked(r) : 0,
        cutoffOverridden: overridden.has(e.id),
        shiftCode: shift.code,
        /** This employee's regular shift, for the "fill blanks" shortcut */
        shift: {
          timeIn: clock(shift.startMinutes),
          breakOut: clock(shift.startMinutes + 4 * 60),
          breakIn: clock(shift.startMinutes + 4 * 60 + shift.breakMinutes),
          timeOut: clock(shift.endMinutes),
        },
        nightHours: r ? nightHours(date, r) : 0,
      }
    }),
  }
}

/* ------------------------ Single-employee monthly calendar & DTR ------------------------ */

export type EmployeeMonthDayStatus =
  | 'present'
  | 'late'
  | 'partial'
  | 'absent'
  | 'incomplete'
  | 'leave'
  | 'ob'
  | 'holiday'
  | 'rest'
  | 'upcoming'

export type DutyWindow = 'full' | 'am' | 'pm' | 'short' | null

const lockedPeriodStatuses = new Set(['review', 'approved', 'released'])

function shiftSpanMinutes(shift: Pick<Shift, 'startMinutes' | 'endMinutes'>) {
  return (shift.endMinutes - shift.startMinutes + 1440) % 1440 || 8 * 60
}

/**
 * Rendered hours for the monthly calendar view. Only deducts the default shift break when the span
 * exceeds 5 hours and no explicit break punches were recorded — so a 08:00–12:00 partial duty reads 4.0h, not 3.0h.
 */
function calendarHoursWorked(r: AttendanceRecord, defaultBreakMinutes: number) {
  if (!r.timeIn || !r.timeOut) return 0
  const spanMs = r.timeOut.getTime() - r.timeIn.getTime()
  const breakMs =
    r.breakOut && r.breakIn
      ? Math.max(0, r.breakIn.getTime() - r.breakOut.getTime())
      : spanMs > 5 * 60 * 60 * 1000
        ? defaultBreakMinutes * 60 * 1000
        : 0
  return Math.max(0, Math.round(((spanMs - breakMs) / 36e5) * 10) / 10)
}

/**
 * Full 1-month attendance & DTR breakdown for a single employee (used by APAY single-employee page
 * and AZONE employee self-service calendar). Distinguishes full duty, late, partial duty (not full day),
 * missing punch, absent, leave, official business, holiday, rest day, and upcoming workdays.
 */
export async function employeeMonthlyAttendance(
  employeeId: string,
  month: string,
  opts: { company?: Company; includeSalary?: boolean } = {},
  q: Exec = db(),
) {
  const [y, m] = month.split('-').map(Number)
  const start = `${month}-01`
  const end = `${month}-${String(lastDayOfMonth(y, m)).padStart(2, '0')}`
  const today = manilaDate()

  const empWhere = opts.company ? and(eq(employees.id, employeeId), eq(employees.company, opts.company)) : eq(employees.id, employeeId)
  const [emp] = await q.select().from(employees).where(empWhere)
  if (!emp) return null

  const [records, approvedLeaves, approvedOt, holidayRows, periods, settings] = await Promise.all([
    q
      .select()
      .from(attendance)
      .where(and(eq(attendance.employeeId, employeeId), between(attendance.date, start, end))),
    q
      .select()
      .from(leaves)
      .where(and(eq(leaves.employeeId, employeeId), eq(leaves.status, 'approved'), overlapping(start, end))),
    q
      .select()
      .from(overtime)
      .where(and(eq(overtime.employeeId, employeeId), eq(overtime.status, 'approved'), between(overtime.date, start, end))),
    q.select().from(holidaysTable).where(between(holidaysTable.date, start, end)),
    q
      .select()
      .from(payrollPeriods)
      .where(and(eq(payrollPeriods.company, emp.company), lte(payrollPeriods.startDate, end), gte(payrollPeriods.endDate, start)))
      .orderBy(asc(payrollPeriods.startDate)),
    getPayrollSettings(q),
  ])

  const shift = (await employeeShifts([employeeId], q, settings)).get(employeeId)!
  const obSet = (await officialBusinessDays([employeeId], start, end, q)).get(employeeId) ?? new Set<string>()
  const byDate = new Map(records.map((r) => [r.date, r]))
  const holidayByDate = new Map(holidayRows.map((h) => [h.date, h]))
  const holidayTypeMap = new Map(holidayRows.map((h) => [h.date, h.type]))
  const otByDate = new Map<string, number>()
  for (const o of approvedOt) otByDate.set(o.date, Math.round(((otByDate.get(o.date) ?? 0) + o.hours) * 100) / 100)

  const span = shiftSpanMinutes(shift)
  const netHours = Math.max(1, Math.round(((span - shift.breakMinutes) / 60) * 10) / 10)
  // A workday is marked 'partial' (not full day duty) when the employee clocked in & out but worked
  // more than 1.5 hours short of their scheduled net shift (e.g., < 6.5h on an 8h shift).
  const partialThreshold = Math.max(1, netHours - 1.5)
  const midpoint = shift.startMinutes + Math.round(span / 2)
  const clock = (mins: number) => `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`

  const days = eachDay(start, end).map((date) => {
    const r = byDate.get(date)
    const h = holidayByDate.get(date) ?? null
    const rest = isRestDay(date, shift)
    const workday = !h && !rest
    const beforeHire = date < emp.hireDate
    const leave = approvedLeaves.find((l) => l.startDate <= date && date <= l.endDate) ?? null
    const onOb = workday && obSet.has(date)
    const hrs = r ? calendarHoursWorked(r, shift.breakMinutes) : 0
    const late = r?.timeIn && workday && !onOb ? lateMinutes(r.timeIn, shift.startMinutes, settings.graceMinutes) : 0
    const under = r?.timeIn && workday && !onOb ? undertimeMinutes(date, r.timeOut, shift) : 0
    const period = periods.find((p) => p.startDate <= date && date <= p.endDate) ?? null
    const locked = !!period && lockedPeriodStatuses.has(period.status)

    let status: EmployeeMonthDayStatus
    let dutyWindow: DutyWindow = null

    if (beforeHire) {
      status = 'rest'
    } else if (h) {
      status = 'holiday'
      if (r?.timeIn && r.timeOut) dutyWindow = hrs < partialThreshold ? 'short' : 'full'
    } else if (rest) {
      status = 'rest'
      if (r?.timeIn && r.timeOut) dutyWindow = hrs < partialThreshold ? 'short' : 'full'
    } else if (onOb) {
      status = 'ob'
      dutyWindow = 'full'
    } else if (leave) {
      status = 'leave'
    } else if (r?.timeIn) {
      if (!r.timeOut && date < today) {
        status = 'incomplete'
      } else if (r.timeOut && hrs < partialThreshold) {
        status = 'partial'
        const inM = manilaMinutes(r.timeIn)
        const outM = manilaMinutes(r.timeOut)
        if (outM <= midpoint + 60 && inM < midpoint) dutyWindow = 'am'
        else if (inM >= midpoint - 60) dutyWindow = 'pm'
        else dutyWindow = 'short'
      } else if (late > 0) {
        status = 'late'
        dutyWindow = 'full'
      } else {
        status = 'present'
        dutyWindow = 'full'
      }
    } else if (date >= today) {
      status = 'upcoming'
    } else {
      status = 'absent'
    }

    return {
      date,
      status,
      dutyWindow,
      timeIn: manilaClock(r?.timeIn ?? null),
      breakOut: manilaClock(r?.breakOut ?? null),
      breakIn: manilaClock(r?.breakIn ?? null),
      timeOut: manilaClock(r?.timeOut ?? null),
      timeInIso: r?.timeIn?.toISOString() ?? null,
      breakOutIso: r?.breakOut?.toISOString() ?? null,
      breakInIso: r?.breakIn?.toISOString() ?? null,
      timeOutIso: r?.timeOut?.toISOString() ?? null,
      hoursWorked: onOb && !r ? netHours : hrs,
      lateMinutes: late,
      undertimeMinutes: under,
      overtimeHours: otByDate.get(date) ?? 0,
      nightHours: r ? nightHours(date, r) : 0,
      source: r?.source ?? null,
      geo: r?.geo ?? null,
      leaveType: leave?.type ?? null,
      leavePaid: leave ? leave.paid : null,
      holidayName: h?.name ?? null,
      holidayType: h?.type ?? null,
      officialBusiness: onOb,
      beforeHire,
      locked,
      periodLabel: period?.label ?? null,
      periodStatus: period?.status ?? null,
    }
  })

  const totalWorkingDays = eachDay(start, end).filter((d) => d >= emp.hireDate && isWorkday(d, shift, holidayTypeMap)).length
  const elapsedWorkdays = days.filter(
    (d) => !d.beforeHire && d.status !== 'rest' && d.status !== 'holiday' && d.status !== 'upcoming',
  ).length
  const presentDays = days.filter((d) => d.status === 'present' || d.status === 'late' || d.status === 'ob').length
  const partialDays = days.filter((d) => d.status === 'partial').length
  const lateDays = days.filter((d) => d.status === 'late').length
  const absentDays = days.filter((d) => d.status === 'absent').length
  const incompleteDays = days.filter((d) => d.status === 'incomplete').length
  const leaveDays = days.filter((d) => d.status === 'leave').length
  const paidLeaveDays = days.filter((d) => d.status === 'leave' && d.leavePaid).length
  const unpaidLeaveDays = days.filter((d) => d.status === 'leave' && d.leavePaid === false).length
  const obDays = days.filter((d) => d.status === 'ob').length
  const lateMinutesTotal = days.reduce((s, d) => s + d.lateMinutes, 0)
  const undertimeMinutesTotal = days.reduce((s, d) => s + d.undertimeMinutes, 0)
  const overtimeHoursTotal = Math.round(days.reduce((s, d) => s + d.overtimeHours, 0) * 100) / 100
  const totalHoursWorked = Math.round(days.reduce((s, d) => s + d.hoursWorked, 0) * 10) / 10
  // Credit partial days proportionally (actual hours / net shift hours, capped at 0.9) for the summary rate
  const partialCredit = days
    .filter((d) => d.status === 'partial')
    .reduce((s, d) => s + Math.min(0.9, d.hoursWorked / netHours), 0)
  const attendanceRate = elapsedWorkdays > 0 ? Math.min(100, Math.round(((presentDays + partialCredit) / elapsedWorkdays) * 100)) : null

  return {
    month,
    today,
    employee: {
      id: emp.id,
      employeeNo: emp.employeeNo,
      fullName: `${emp.firstName} ${emp.lastName}`,
      position: emp.position,
      department: emp.department,
      employmentType: emp.employmentType,
      status: emp.status,
      workSchedule: emp.workSchedule,
      payBasis: emp.payBasis,
      ...(opts.includeSalary ? { monthlyBasic: emp.monthlyBasic } : {}),
    },
    shift: {
      code: shift.code,
      name: shift.name,
      startMinutes: shift.startMinutes,
      endMinutes: shift.endMinutes,
      breakMinutes: shift.breakMinutes,
      restDays: shift.restDays,
      netHours,
      regular: {
        timeIn: clock(shift.startMinutes),
        breakOut: clock(shift.startMinutes + 4 * 60),
        breakIn: clock(shift.startMinutes + 4 * 60 + shift.breakMinutes),
        timeOut: clock(shift.endMinutes),
      },
    },
    periods: periods.map((p) => ({
      id: p.id,
      label: p.label,
      start: p.startDate,
      end: p.endDate,
      status: p.status,
      locked: lockedPeriodStatuses.has(p.status),
    })),
    summary: {
      workingDays: elapsedWorkdays,
      totalWorkingDays,
      presentDays,
      partialDays,
      lateDays,
      lateMinutes: lateMinutesTotal,
      undertimeMinutes: undertimeMinutesTotal,
      absentDays,
      incompleteDays,
      leaveDays,
      paidLeaveDays,
      unpaidLeaveDays,
      obDays,
      overtimeHours: overtimeHoursTotal,
      totalHoursWorked,
      attendanceRate,
    },
    days,
  }
}
