import { Decimal } from 'decimal.js'
import { and, eq, gte, inArray, lte, ne } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { payrollLines, payrollPeriods, type LineItem } from '../db/schema.js'
import { money } from '../lib/money.js'

/**
 * What each employee has earned so far in a calendar year, from computed payslips (every cut-off ending in that year).
 * Used for the 13th month, the ₱90,000 benefits exemption, VL-conversion de minimis, final pay and BIR 2316.
 */
export type YearToDate = {
  /** Basic salary actually earned: basic − absences − lates (the 13th month base) */
  basicEarned: string
  grossPay: string
  /** 13th month already paid this year */
  thirteenthPaid: string
  /** How much of the ₱90,000 13th month / benefits exemption is used */
  benefitsExempt: string
  /** Converted VL days already treated as de minimis (max 10 a year) */
  vlExemptDays: number
  /** Non-taxable pay: de minimis + exempt one-time earnings */
  nonTaxable: string
  sss: string
  philhealth: string
  pagibig: string
  taxableIncome: string
  withholdingTax: string
  cutoffs: number
}

const zero = (): YearToDate => ({
  basicEarned: '0.00',
  grossPay: '0.00',
  thirteenthPaid: '0.00',
  benefitsExempt: '0.00',
  vlExemptDays: 0,
  nonTaxable: '0.00',
  sss: '0.00',
  philhealth: '0.00',
  pagibig: '0.00',
  taxableIncome: '0.00',
  withholdingTax: '0.00',
  cutoffs: 0,
})

const add = (a: string, b: unknown) => money(new Decimal(a).plus(String(b ?? 0)))

/** Year-to-date totals per employee. `excludePeriodId` leaves out the cut-off being computed; `onlyReleased` for statutory reports. */
export async function yearToDate(employeeIds: string[], year: string, opts: { excludePeriodId?: string; onlyReleased?: boolean } = {}, q: Exec = db()) {
  const out = new Map<string, YearToDate>(employeeIds.map((id) => [id, zero()]))
  if (!employeeIds.length) return out
  const rows = await q
    .select({ line: payrollLines, status: payrollPeriods.status })
    .from(payrollLines)
    .innerJoin(payrollPeriods, eq(payrollPeriods.id, payrollLines.periodId))
    .where(
      and(
        inArray(payrollLines.employeeId, employeeIds),
        gte(payrollPeriods.endDate, `${year}-01-01`),
        lte(payrollPeriods.endDate, `${year}-12-31`),
        opts.excludePeriodId ? ne(payrollPeriods.id, opts.excludePeriodId) : undefined,
        opts.onlyReleased ? inArray(payrollPeriods.status, ['released']) : undefined,
      ),
    )
  for (const { line: l } of rows) {
    const t = out.get(l.employeeId)!
    t.basicEarned = money(new Decimal(t.basicEarned).plus(l.basicPay).minus(l.absencesDeduction).minus(l.lateDeduction))
    t.grossPay = add(t.grossPay, l.grossPay)
    t.sss = add(t.sss, l.sss)
    t.philhealth = add(t.philhealth, l.philhealth)
    t.pagibig = add(t.pagibig, l.pagibig)
    t.taxableIncome = add(t.taxableIncome, l.taxableIncome)
    t.withholdingTax = add(t.withholdingTax, l.withholdingTax)
    t.cutoffs++
    for (const x of l.extraItems as LineItem[]) {
      if (x.kind === 'thirteenth_month') t.thirteenthPaid = add(t.thirteenthPaid, x.amount)
      if (x.kind === 'thirteenth_month' || x.kind === 'bonus') t.benefitsExempt = add(t.benefitsExempt, x.exempt ?? 0)
      if (x.kind === 'leave_conversion' && Number(x.exempt ?? 0) > 0) {
        // Exempt days = exempt amount ÷ the day rate of that conversion
        const perDay = x.days ? new Decimal(x.amount).div(x.days) : new Decimal(0)
        t.vlExemptDays += perDay.gt(0) ? Math.round(new Decimal(x.exempt!).div(perDay).toNumber() * 100) / 100 : 0
      }
    }
    // Non-taxable = gross − taxable − employee contributions
    const nonTax = new Decimal(l.grossPay).minus(l.taxableIncome).minus(l.sss).minus(l.philhealth).minus(l.pagibig)
    t.nonTaxable = money(new Decimal(t.nonTaxable).plus(Decimal.max(nonTax, 0)))
  }
  return out
}
