import { and, eq, gte, inArray, lte } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { employees, leaves, payEntries, payrollPeriods } from '../db/schema.js'
import { manilaDate } from '../lib/dates.js'

export const leaveLabels = { vacation: 'Vacation Leave', sick: 'Sick Leave', emergency: 'Emergency Leave', birthday: 'Birthday Leave' } as const
export type PaidLeave = keyof typeof leaveLabels

export type LeaveBalance = { type: PaidLeave; label: string; total: number; used: number; converted: number; available: number }

/**
 * Leave credits per employee for a year: credits − approved − pending − converted to cash.
 * Vacation leave converted in a payroll (pay entries) counts as used.
 */
export async function leaveBalancesFor(employeeIds: string[], year = manilaDate().slice(0, 4), q: Exec = db()) {
  const out = new Map<string, LeaveBalance[]>()
  if (!employeeIds.length) return out
  const [emps, taken, converted] = await Promise.all([
    q.select().from(employees).where(inArray(employees.id, employeeIds)),
    q
      .select()
      .from(leaves)
      .where(and(inArray(leaves.employeeId, employeeIds), inArray(leaves.status, ['approved', 'pending']), gte(leaves.startDate, `${year}-01-01`), lte(leaves.startDate, `${year}-12-31`))),
    q
      .select({ employeeId: payEntries.employeeId, days: payEntries.days })
      .from(payEntries)
      .innerJoin(payrollPeriods, eq(payrollPeriods.id, payEntries.periodId))
      .where(
        and(
          inArray(payEntries.employeeId, employeeIds),
          eq(payEntries.kind, 'leave_conversion'),
          gte(payrollPeriods.endDate, `${year}-01-01`),
          lte(payrollPeriods.endDate, `${year}-12-31`),
        ),
      ),
  ])
  for (const e of emps) {
    const credits: Record<PaidLeave, number> = { vacation: e.vacationCredits, sick: e.sickCredits, emergency: e.emergencyCredits, birthday: e.birthdayCredits }
    const mine = taken.filter((l) => l.employeeId === e.id)
    const conv = converted.filter((c) => c.employeeId === e.id).reduce((s, c) => s + (c.days ?? 0), 0)
    out.set(
      e.id,
      (Object.keys(leaveLabels) as PaidLeave[]).map((type) => {
        const days = (status: string) => mine.filter((l) => l.type === type && l.status === status).reduce((s, l) => s + l.days, 0)
        const used = days('approved')
        const convertedDays = type === 'vacation' ? conv : 0
        return {
          type,
          label: leaveLabels[type],
          total: credits[type],
          used,
          converted: convertedDays,
          available: Math.max(0, credits[type] - used - days('pending') - convertedDays),
        }
      }),
    )
  }
  return out
}

export async function leaveBalances(employeeId: string, q?: Exec) {
  return (await leaveBalancesFor([employeeId], undefined, q)).get(employeeId) ?? []
}
