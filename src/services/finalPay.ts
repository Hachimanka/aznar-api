import { Decimal } from 'decimal.js'
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'
import type { Exec, Tx } from '../db/index.js'
import {
  adjustments,
  employeeRecords,
  employees,
  finalPays,
  payrollLines,
  payrollPeriods,
  type ClearanceItem,
  type FinalPayItem,
} from '../db/schema.js'
import {
  BENEFITS_EXEMPT_CAP,
  VL_CONVERSION_EXEMPT_DAYS,
  annualIncomeTax,
  computeCutoff,
  dailyRate,
  splitExempt,
  sum,
  thirteenthMonth,
} from '../lib/payroll.js'
import { addDays } from '../lib/dates.js'
import { money } from '../lib/money.js'
import { badRequest, conflict, notFound } from '../lib/http.js'
import { periodAttendance } from './attendance.js'
import { yearToDate } from './yearToDate.js'
import { leaveBalancesFor } from './leaveBalances.js'

/**
 * Clearance & final pay (checklist #36). For an employee leaving on `separationDate`:
 * earnings  = unpaid salary since the last processed payroll (prorated, from the time records)
 *           + prorated 13th month (basic earned this year ÷ 12, less any paid) + unused VL converted to cash
 *           + a tax refund if too much was withheld this year
 * deductions = SSS / PhilHealth / Pag-IBIG for the unpaid days, the year-end tax balance, unpaid loan balances
 *           + anything HR adds (e.g. unreturned company property)
 * The tax adjustment annualizes this employer's pay for the year (income from a previous employer isn't known here).
 */

const pesos = (d: Decimal.Value) => money(new Decimal(d))
const item = (key: string, label: string, amount: Decimal.Value, note?: string): FinalPayItem => ({ key, label, amount: pesos(amount), note, included: true })

export async function computeFinalPay(employeeId: string, separationDate: string, q: Exec) {
  const [e] = await q.select().from(employees).where(eq(employees.id, employeeId))
  if (!e) throw notFound('Employee')
  if (separationDate < e.hireDate) throw badRequest('The separation date is before the hire date')
  const year = separationDate.slice(0, 4)

  // Salary already handled by a payroll that's approved or released (or under review)
  const [last] = await q
    .select({ endDate: payrollPeriods.endDate })
    .from(payrollLines)
    .innerJoin(payrollPeriods, eq(payrollPeriods.id, payrollLines.periodId))
    .where(and(eq(payrollLines.employeeId, employeeId), inArray(payrollPeriods.status, ['review', 'approved', 'released'])))
    .orderBy(desc(payrollPeriods.endDate))
    .limit(1)
  const from = last ? addDays(last.endDate, 1) : e.hireDate
  const earnings: FinalPayItem[] = []
  const deductions: FinalPayItem[] = []
  const daily = dailyRate(e.monthlyBasic)
  let basicEarnedNow = new Decimal(0)
  let taxableNow = new Decimal(0)
  let workedDays = 0

  if (from <= separationDate) {
    const a = (await periodAttendance([employeeId], from, separationDate, q)).get(employeeId)!
    // Prorated: everyone is paid by the day for a partial cut-off
    const r = computeCutoff({
      monthlyBasic: money(e.monthlyBasic),
      deMinimis: '0',
      taxableAllowances: '0',
      absentDays: a.absentDays,
      unpaidLeaveDays: a.unpaidLeaveDays,
      lateMinutes: a.lateMinutes,
      undertimeMinutes: a.undertimeMinutes,
      overtime: a.overtime,
      otherDeductions: [],
      payBasis: 'daily',
      daysPresent: a.daysPresent,
      paidLeaveDays: a.paidLeaveDays,
      unworkedRegularHolidays: a.unworkedRegularHolidays,
      dayWork: a.dayWork,
      nightHours: a.nightHours,
    })
    workedDays = a.daysPresent + a.paidLeaveDays + a.unworkedRegularHolidays
    basicEarnedNow = new Decimal(r.basicPay).minus(r.lateDeduction)
    earnings.push(item('salary', `Salary ${from} to ${separationDate}`, r.basicPay, `${workedDays} paid day(s) × ${pesos(daily)}`))
    if (Number(r.holidayPay) > 0) earnings.push(item('holiday', 'Holiday / rest-day pay', r.holidayPay))
    if (Number(r.nightDiffPay) > 0) earnings.push(item('night', 'Night differential', r.nightDiffPay))
    if (Number(r.overtimePay) > 0) earnings.push(item('overtime', 'Overtime', r.overtimePay))
    if (Number(r.lateDeduction) > 0) deductions.push(item('late', 'Late / undertime', r.lateDeduction))
    if (workedDays > 0) {
      deductions.push(item('sss', 'SSS', r.sss), item('philhealth', 'PhilHealth', r.philhealth), item('pagibig', 'Pag-IBIG', r.pagibig))
      taxableNow = new Decimal(r.grossPay).minus(r.sss).minus(r.philhealth).minus(r.pagibig)
    }
  }

  const ytd = (await yearToDate([employeeId], year, {}, q)).get(employeeId)!
  // Prorated 13th month
  const due13 = Decimal.max(new Decimal(thirteenthMonth(money(new Decimal(ytd.basicEarned).plus(basicEarnedNow)))).minus(ytd.thirteenthPaid), 0)
  const split13 = splitExempt(pesos(due13), money(new Decimal(BENEFITS_EXEMPT_CAP).minus(ytd.benefitsExempt)))
  if (due13.gt(0)) earnings.push(item('thirteenth', 'Prorated 13th month pay', due13, `Basic earned this year ÷ 12, less ${pesos(ytd.thirteenthPaid)} already paid`))
  taxableNow = taxableNow.plus(split13.taxable)

  // Unused vacation leave
  const vl = (await leaveBalancesFor([employeeId], year, q)).get(employeeId)?.find((b) => b.type === 'vacation')
  if (vl && vl.available > 0) {
    const exemptDays = Math.min(vl.available, Math.max(0, VL_CONVERSION_EXEMPT_DAYS - ytd.vlExemptDays))
    earnings.push(item('vl', `Unused vacation leave (${vl.available} day${vl.available === 1 ? '' : 's'})`, daily.times(vl.available)))
    taxableNow = taxableNow.plus(daily.times(vl.available - exemptDays))
  }

  // Year-end tax adjustment
  const annualTaxable = new Decimal(ytd.taxableIncome).plus(Decimal.max(taxableNow, 0))
  const taxDue = new Decimal(annualIncomeTax(money(annualTaxable)))
  const balance = taxDue.minus(ytd.withholdingTax)
  if (balance.gt(0)) deductions.push(item('tax', 'Withholding tax (year-end adjustment)', balance))
  else if (balance.lt(0)) earnings.push(item('tax_refund', 'Tax refund (over-withheld this year)', balance.abs()))

  // Unpaid loans
  const loans = await q
    .select()
    .from(adjustments)
    .where(and(eq(adjustments.employeeId, employeeId), eq(adjustments.kind, 'deduction'), eq(adjustments.active, true), isNotNull(adjustments.balance)))
  for (const l of loans) if (Number(l.balance) > 0) deductions.push(item(`loan_${l.id}`, `Loan balance: ${l.name}`, l.balance!))

  // Clearance checklist: every unreturned asset, plus the usual steps
  const assets = await q
    .select()
    .from(employeeRecords)
    .where(and(eq(employeeRecords.employeeId, employeeId), eq(employeeRecords.kind, 'asset')))
  const clearance: ClearanceItem[] = [
    ...assets
      .filter((a) => !a.data.dateReturned)
      .map((a) => ({ key: `asset_${a.id}`, label: `Return ${String(a.data.name)}${a.data.assetTag ? ` (${String(a.data.assetTag)})` : ''}`, done: false })),
    { key: 'handover', label: 'Work turned over to the department', done: false },
    { key: 'id', label: 'Company ID returned', done: false },
    { key: 'accounts', label: 'System accounts and access removed', done: false },
    { key: 'exit', label: 'Exit interview done', done: false },
    { key: 'quitclaim', label: 'Quitclaim / release signed', done: false },
  ]

  return {
    earnings,
    deductions,
    clearance,
    basis: {
      salaryFrom: from,
      separationDate,
      paidDays: workedDays,
      dailyRate: pesos(daily),
      basicEarnedYtd: money(new Decimal(ytd.basicEarned).plus(basicEarnedNow)),
      thirteenthPaidYtd: ytd.thirteenthPaid,
      taxableYtd: ytd.taxableIncome,
      taxWithheldYtd: ytd.withholdingTax,
      annualTaxable: pesos(annualTaxable),
      annualTaxDue: pesos(taxDue),
      vlDays: vl?.available ?? 0,
    },
  }
}

export const netOf = (earnings: FinalPayItem[], deductions: FinalPayItem[]) =>
  money(
    new Decimal(sum(earnings.filter((x) => x.included).map((x) => x.amount))).minus(sum(deductions.filter((x) => x.included).map((x) => x.amount))),
  )

/**
 * Recompute a draft statement, keeping what HR did: items HR added (key manual_*), unticked items and ticked clearance steps.
 */
export async function saveFinalPay(employeeId: string, separationDate: string, tx: Tx) {
  const [existing] = await tx.select().from(finalPays).where(eq(finalPays.employeeId, employeeId)).for('update')
  if (existing && existing.status !== 'draft') throw conflict(`This final pay is already ${existing.status}`)
  const c = await computeFinalPay(employeeId, separationDate, tx)
  const keep = (fresh: FinalPayItem[], old: FinalPayItem[] = []) => [
    ...fresh.map((x) => ({ ...x, included: old.find((o) => o.key === x.key)?.included ?? true })),
    ...old.filter((o) => o.key.startsWith('manual_')),
  ]
  const earnings = keep(c.earnings, existing?.earnings)
  const deductions = keep(c.deductions, existing?.deductions)
  const clearance = [
    ...c.clearance.map((x) => {
      const o = existing?.clearance.find((y) => y.key === x.key)
      return o ? { ...x, done: o.done, note: o.note } : x
    }),
    ...(existing?.clearance.filter((y) => y.key.startsWith('manual_')) ?? []),
  ]
  const values = { employeeId, separationDate, earnings, deductions, clearance, basis: c.basis, netPay: netOf(earnings, deductions), status: 'draft' as const }
  const [row] = existing
    ? await tx.update(finalPays).set(values).where(eq(finalPays.id, existing.id)).returning()
    : await tx.insert(finalPays).values(values).returning()
  return row
}
