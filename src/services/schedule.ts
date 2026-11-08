import { inArray } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { employees, holidays as holidaysTable, shifts } from '../db/schema.js'
import { addDays, manilaInstant } from '../lib/dates.js'
import type { DayType } from '../lib/payroll.js'
import type { HolidayType } from '../lib/holidays.js'
import { getPayrollSettings, type PayrollSettings } from './core.js'

/** A work schedule. Minutes after midnight (Manila); end < start means it ends the next day. */
export type Shift = {
  id: string | null
  code: string
  name: string
  startMinutes: number
  endMinutes: number
  breakMinutes: number
  /** 0 = Sunday … 6 = Saturday */
  restDays: number[]
}

/** The holiday calendar as date → type. (`.has(date)` works as before for "is it a holiday?") */
export async function getHolidays(q: Exec = db()) {
  const rows = await q.select({ date: holidaysTable.date, type: holidaysTable.type }).from(holidaysTable)
  return new Map<string, HolidayType>(rows.map((r) => [r.date, r.type]))
}

/** Employees without an assigned shift work the company default: Settings shift start, 9-hour span with a 1-hour break, Mon–Fri. */
export function defaultShift(settings: Pick<PayrollSettings, 'shiftStartMinutes'>): Shift {
  const start = settings.shiftStartMinutes
  return { id: null, code: 'DEFAULT', name: 'Company default', startMinutes: start, endMinutes: (start + 9 * 60) % 1440, breakMinutes: 60, restDays: [0, 6] }
}

/** Each employee's shift (assigned, or the company default). */
export async function employeeShifts(employeeIds: string[], q: Exec = db(), settings?: PayrollSettings) {
  const out = new Map<string, Shift>()
  if (!employeeIds.length) return out
  const [rows, s] = await Promise.all([
    q.select({ employeeId: employees.id, shiftId: employees.shiftId }).from(employees).where(inArray(employees.id, employeeIds)),
    settings ? Promise.resolve(settings) : getPayrollSettings(q),
  ])
  const ids = [...new Set(rows.map((r) => r.shiftId).filter((x): x is string => !!x))]
  const assigned = ids.length ? await q.select().from(shifts).where(inArray(shifts.id, ids)) : []
  const byId = new Map(assigned.map((x) => [x.id, x as Shift]))
  const fallback = defaultShift(s)
  for (const r of rows) out.set(r.employeeId, (r.shiftId && byId.get(r.shiftId)) || fallback)
  return out
}

export function weekday(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

export const isRestDay = (day: string, shift: Shift) => shift.restDays.includes(weekday(day))

/** What kind of day this is for someone on this shift. */
export function dayType(day: string, shift: Shift, holidays: Map<string, HolidayType>): DayType {
  const rest = isRestDay(day, shift)
  const h = holidays.get(day)
  if (h === 'regular') return rest ? 'regular_rest' : 'regular'
  if (h === 'special') return rest ? 'special_rest' : 'special'
  return rest ? 'rest' : 'ordinary'
}

/** A workday: not a rest day and not a holiday. Absences, lates and leave only count on these. */
export const isWorkday = (day: string, shift: Shift, holidays: Map<string, unknown>) => !isRestDay(day, shift) && !holidays.has(day)

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))

/**
 * Hours worked between 10:00 PM and 6:00 AM (Manila), minus any break taken in that window.
 * Covers shifts that start the evening before or run past midnight.
 */
export function nightHours(date: string, r: { timeIn: Date | null; timeOut: Date | null; breakOut: Date | null; breakIn: Date | null }) {
  if (!r.timeIn || !r.timeOut) return 0
  const t0 = r.timeIn.getTime()
  const t1 = r.timeOut.getTime()
  let ms = 0
  for (const offset of [-1, 0, 1]) {
    const night = addDays(date, offset)
    const w0 = manilaInstant(night, 22, 0).getTime()
    const w1 = manilaInstant(addDays(night, 1), 6, 0).getTime()
    ms += overlap(t0, t1, w0, w1)
    if (r.breakOut && r.breakIn) ms -= overlap(r.breakOut.getTime(), r.breakIn.getTime(), w0, w1)
  }
  return Math.max(0, Math.round((ms / 36e5) * 100) / 100)
}
