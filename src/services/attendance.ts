import { and, asc, between, eq, gte, inArray, lte, ne } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { attendance, attendanceOverrides, employees, leaves, overtime, payrollPeriods } from '../db/schema.js'
import { eachDay, manilaDate, manilaInstant, manilaMinutes } from '../lib/dates.js'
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
