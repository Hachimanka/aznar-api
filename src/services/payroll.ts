import { and, eq, inArray, isNotNull, lte, ne } from 'drizzle-orm'
import { Decimal } from 'decimal.js'
import { db, type Exec, type Tx } from '../db/index.js'
import { adjustments, employees, finalPays, payEntries, payrollLines, payrollPeriods, type Company, type LineItem, type periodStatus } from '../db/schema.js'
import { BENEFITS_EXEMPT_CAP, VL_CONVERSION_EXEMPT_DAYS, computeCutoff, dailyRate, splitExempt, sum, thirteenthMonth, type CutoffInput } from '../lib/payroll.js'
import { yearToDate, type YearToDate } from './yearToDate.js'
import { getPayrollSettings } from './core.js'
import { cutoffFor, manilaDate, periodLabel } from '../lib/dates.js'
import { money } from '../lib/money.js'
import { badRequest, conflict, forbidden, notFound } from '../lib/http.js'
import { can, type Role } from '../lib/permissions.js'
import { cutoffAttendance } from './attendance.js'
import { notify } from './core.js'

export type PeriodStatus = (typeof periodStatus)[number]

/** Make sure the company's cut-off containing today exists, so there's always an open period to process. */
export async function ensureCurrentPeriod(company: Company, today = manilaDate(), q: Exec = db()) {
  const { start, end } = cutoffFor(today)
  await q
    .insert(payrollPeriods)
    .values({ company, startDate: start, endDate: end, label: periodLabel(start, end), payDate: end })
    .onConflictDoNothing({ target: [payrollPeriods.company, payrollPeriods.endDate] })
}

async function lockPeriod(q: Exec, periodId: string) {
  // FOR UPDATE: two people can't compute or approve the same cut-off at the same moment
  const [p] = await q.select().from(payrollPeriods).where(eq(payrollPeriods.id, periodId)).for('update')
  if (!p) throw notFound('Payroll period')
  return p
}

/** Run the engine for every active employee and replace the period's payroll lines. Run inside a transaction. */
export async function computePeriod(periodId: string, actor: { userId?: string }, q: Exec) {
  const period = await lockPeriod(q, periodId)
  if (period.status !== 'draft' && period.status !== 'computed') throw conflict(`A ${period.status} payroll can no longer be recomputed`)

  // Someone with a final pay statement is paid through it, not the regular payroll (no double pay)
  const separated = new Set((await q.select({ id: finalPays.employeeId }).from(finalPays)).map((f) => f.id))
  const staff = (
    await q
      .select()
      .from(employees)
      .where(and(eq(employees.company, period.company), ne(employees.status, 'resigned'), lte(employees.hireDate, period.endDate)))
  ).filter((e) => !separated.has(e.id))
  const ids = staff.map((e) => e.id)
  const settings = await getPayrollSettings(q)
  const year = period.endDate.slice(0, 4)
  // The 13th month is paid once, in the final December cut-off (Dec 11–25; also supports legacy Dec 16–31)
  const thirteenthHere = settings.thirteenthMonthAuto !== false && (period.endDate.endsWith('-12-25') || period.endDate.endsWith('-12-31'))
  const [ytd, entries] = await Promise.all([
    yearToDate(ids, year, { excludePeriodId: period.id }, q),
    ids.length ? q.select().from(payEntries).where(eq(payEntries.periodId, period.id)) : Promise.resolve([]),
  ])
  const [summary, adj] = await Promise.all([
    cutoffAttendance(period, ids, q),
    ids.length
      ? q
          .select()
          .from(adjustments)
          .where(and(inArray(adjustments.employeeId, ids), eq(adjustments.active, true)))
      : Promise.resolve([]),
  ])

  const lines = staff.map((e) => {
    const a = summary.get(e.id)!
    const mine = adj.filter((x) => x.employeeId === e.id)
    const allowanceRows = mine.filter((x) => x.kind === 'allowance')
    // A loan never deducts more than its remaining balance
    const deductionItems: LineItem[] = mine
      .filter((x) => x.kind === 'deduction')
      .map((x) => ({ label: x.name, amount: money(x.balance != null ? Decimal.min(x.amount, x.balance) : x.amount), adjustmentId: x.id }))
      .filter((d) => Number(d.amount) > 0)

    const input: CutoffInput = {
      monthlyBasic: money(e.monthlyBasic),
      deMinimis: sum(allowanceRows.filter((x) => x.category === 'de_minimis').map((x) => money(x.amount))),
      taxableAllowances: sum(allowanceRows.filter((x) => x.category !== 'de_minimis').map((x) => money(x.amount))),
      absentDays: a.absentDays,
      unpaidLeaveDays: a.unpaidLeaveDays,
      lateMinutes: a.lateMinutes,
      undertimeMinutes: a.undertimeMinutes,
      overtime: a.overtime,
      otherDeductions: deductionItems,
      payBasis: e.payBasis,
      daysPresent: a.daysPresent,
      paidLeaveDays: a.paidLeaveDays,
      unworkedRegularHolidays: a.unworkedRegularHolidays,
      dayWork: a.dayWork,
      nightHours: a.nightHours,
    }
    // First pass gives this cut-off's basic earned (for the 13th month); one-time earnings don't change it
    const base = computeCutoff(input)
    const extra = extraEarnings({
      employee: e,
      ytd: ytd.get(e.id)!,
      entries: entries.filter((x) => x.employeeId === e.id),
      basicEarnedNow: money(new Decimal(base.basicPay).minus(base.absencesDeduction).minus(base.lateDeduction)),
      thirteenthHere,
    })
    deductionItems.push(...extra.deductions)
    const r = computeCutoff({ ...input, extraEarnings: extra.total, extraExempt: extra.exempt, otherDeductions: deductionItems })

    return {
      result: r,
      row: {
        periodId: period.id,
        employeeId: e.id,
        employeeNo: e.employeeNo,
        name: `${e.firstName} ${e.lastName}`,
        department: e.department,
        monthlyBasic: money(e.monthlyBasic),
        basicPay: r.basicPay,
        holidayPay: r.holidayPay,
        nightDiffPay: r.nightDiffPay,
        overtimePay: r.overtimePay,
        allowances: r.allowances,
        absencesDeduction: r.absencesDeduction,
        lateDeduction: r.lateDeduction,
        extraEarnings: r.extraEarnings,
        grossPay: r.grossPay,
        sss: r.sss,
        philhealth: r.philhealth,
        pagibig: r.pagibig,
        taxableIncome: r.taxableIncome,
        withholdingTax: r.withholdingTax,
        otherDeductions: r.otherDeductions,
        totalDeductions: r.totalDeductions,
        netPay: r.netPay,
        employerSss: r.employer.sss,
        employerPhilhealth: r.employer.philhealth,
        employerPagibig: r.employer.pagibig,
        allowanceItems: allowanceRows.map((x) => ({ label: x.name, amount: money(x.amount) })),
        deductionItems,
        extraItems: extra.items,
      },
    }
  })

  await q.delete(payrollLines).where(eq(payrollLines.periodId, period.id))
  if (lines.length) await q.insert(payrollLines).values(lines.map((l) => l.row))

  const results = lines.map((l) => l.result)
  const [updated] = await q
    .update(payrollPeriods)
    .set({
      headcount: lines.length,
      gross: sum(results.map((r) => r.grossPay)),
      deductions: sum(results.map((r) => r.totalDeductions)),
      net: sum(results.map((r) => r.netPay)),
      employerContributions: sum(results.flatMap((r) => [r.employer.sss, r.employer.philhealth, r.employer.pagibig])),
      status: 'computed',
      computedAt: new Date(),
      computedById: actor.userId ?? null,
      approvedBy: null,
      approvedById: null,
    })
    .where(eq(payrollPeriods.id, period.id))
    .returning()
  return updated
}

type PayEntry = typeof payEntries.$inferSelect

/**
 * One-time earnings for one employee's cut-off, with the tax-exempt part of each:
 * - 13th month (auto in the Dec 11–25 cut-off): basic earned this year ÷ 12, less any already paid
 * - 13th month + bonuses are exempt up to ₱90,000 a year; the rest is taxable
 * - VL conversion: days × daily rate; up to 10 days a year are de minimis
 * - other taxable / non-taxable earnings as entered; deductions go with the other post-tax deductions
 */
export function extraEarnings(args: {
  employee: { monthlyBasic: string }
  ytd: YearToDate
  entries: PayEntry[]
  basicEarnedNow: string
  thirteenthHere: boolean
}) {
  const items: LineItem[] = []
  const deductions: LineItem[] = []
  let benefitsLeft = new Decimal(BENEFITS_EXEMPT_CAP).minus(args.ytd.benefitsExempt)
  let vlDaysLeft = Math.max(0, VL_CONVERSION_EXEMPT_DAYS - args.ytd.vlExemptDays)
  const daily = dailyRate(args.employee.monthlyBasic)

  const benefit = (label: string, amount: string, kind: 'thirteenth_month' | 'bonus', payEntryId?: string) => {
    if (Number(amount) <= 0) return
    const { exempt } = splitExempt(amount, money(benefitsLeft))
    benefitsLeft = benefitsLeft.minus(exempt)
    items.push({ label, amount, kind, exempt, payEntryId })
  }

  const manual13th = args.entries.filter((x) => x.kind === 'thirteenth_month')
  if (args.thirteenthHere && !manual13th.length) {
    const due = new Decimal(thirteenthMonth(money(new Decimal(args.ytd.basicEarned).plus(args.basicEarnedNow)))).minus(args.ytd.thirteenthPaid)
    benefit('13th Month Pay', money(Decimal.max(due, 0)), 'thirteenth_month')
  }
  for (const x of manual13th) benefit(x.label, money(x.amount), 'thirteenth_month', x.id)
  for (const x of args.entries.filter((e) => e.kind === 'bonus')) benefit(x.label, money(x.amount), 'bonus', x.id)

  for (const x of args.entries.filter((e) => e.kind === 'leave_conversion')) {
    const days = x.days ?? 0
    const amount = money(daily.times(days))
    const exemptDays = Math.min(days, vlDaysLeft)
    vlDaysLeft -= exemptDays
    items.push({ label: x.label, amount, kind: 'leave_conversion', exempt: money(daily.times(exemptDays)), days, payEntryId: x.id })
  }
  for (const x of args.entries.filter((e) => e.kind === 'other_taxable'))
    items.push({ label: x.label, amount: money(x.amount), kind: 'other_taxable', exempt: '0.00', payEntryId: x.id })
  for (const x of args.entries.filter((e) => e.kind === 'other_non_taxable'))
    items.push({ label: x.label, amount: money(x.amount), kind: 'other_non_taxable', exempt: money(x.amount), payEntryId: x.id })
  for (const x of args.entries.filter((e) => e.kind === 'deduction'))
    deductions.push({ label: x.label, amount: money(x.amount), kind: 'deduction', payEntryId: x.id })

  return {
    items: items.filter((i) => Number(i.amount) > 0),
    deductions,
    total: sum(items.map((i) => i.amount)),
    exempt: sum(items.map((i) => i.exempt ?? '0')),
  }
}

/**
 * Lock a cut-off before its attendance changes. Only draft/computed payrolls accept edits; a computed one
 * goes back to draft (lines cleared) so it can't move to review with numbers from the old attendance.
 */
export async function reopenForAttendance(periodId: string, tx: Tx) {
  const period = await lockPeriod(tx, periodId)
  if (period.status !== 'draft' && period.status !== 'computed') throw conflict(`Attendance of a ${period.status} payroll can no longer be changed`)
  if (period.status === 'computed') {
    await tx.delete(payrollLines).where(eq(payrollLines.periodId, period.id))
    await tx
      .update(payrollPeriods)
      .set({ status: 'draft', headcount: 0, gross: '0', deductions: '0', net: '0', employerContributions: '0', computedAt: null, computedById: null })
      .where(eq(payrollPeriods.id, period.id))
  }
  return period
}

const transitions: Partial<Record<PeriodStatus, PeriodStatus[]>> = {
  computed: ['draft', 'review'],
  review: ['computed', 'approved'],
  approved: ['released'],
}

/** Move a period through draft ← computed → review → approval → release, enforcing permissions (HR runs every step). Run inside a transaction. */
export async function transitionPeriod(periodId: string, to: PeriodStatus, actor: { userId: string; name: string; role: Role }, tx: Tx) {
  const period = await lockPeriod(tx, periodId)
  if (!transitions[period.status]?.includes(to)) throw conflict(`Cannot move payroll from ${period.status} to ${to}`)

  const patch: Partial<typeof payrollPeriods.$inferInsert> = { status: to }
  if (to === 'draft') {
    if (!can(actor.role, 'payroll.process')) throw forbidden()
    await tx.delete(payrollLines).where(eq(payrollLines.periodId, period.id))
    Object.assign(patch, {
      headcount: 0,
      gross: '0',
      deductions: '0',
      net: '0',
      employerContributions: '0',
      computedAt: null,
      computedById: null,
    })
  }
  if (to === 'review' && !can(actor.role, 'payroll.process')) throw forbidden()
  if (to === 'computed' && !can(actor.role, 'payroll.process') && !can(actor.role, 'payroll.approve')) throw forbidden()
  if (to === 'approved') {
    if (!can(actor.role, 'payroll.approve')) throw forbidden()
    patch.approvedBy = actor.name
    patch.approvedById = actor.userId
  }
  if (to === 'released') {
    if (!can(actor.role, 'payroll.release')) throw forbidden()
    await releaseEffects(period.id, period.label, tx)
    patch.releasedAt = new Date()
  }

  const [updated] = await tx.update(payrollPeriods).set(patch).where(eq(payrollPeriods.id, period.id)).returning()
  return updated
}

/** On release: amortize loans and notify every employee that their payslip is ready. */
async function releaseEffects(periodId: string, label: string, tx: Tx) {
  const lines = await tx.select().from(payrollLines).where(eq(payrollLines.periodId, periodId))
  if (!lines.length) throw badRequest('This payroll has no computed lines')

  const loans = await tx
    .select()
    .from(adjustments)
    .where(
      and(
        inArray(
          adjustments.employeeId,
          lines.map((l) => l.employeeId),
        ),
        eq(adjustments.kind, 'deduction'),
        eq(adjustments.active, true),
        isNotNull(adjustments.balance),
      ),
    )
  for (const loan of loans) {
    const items = lines.find((l) => l.employeeId === loan.employeeId)?.deductionItems ?? []
    // Matched by loan id; lines computed before loans were linked fall back to the name
    const paid = items.find((d) => d.adjustmentId === loan.id) ?? items.find((d) => !d.adjustmentId && d.label === loan.name)
    if (!paid) continue
    const remaining = Decimal.max(new Decimal(loan.balance!).minus(paid.amount), 0)
    await tx
      .update(adjustments)
      .set({ balance: remaining.toFixed(2), active: !remaining.isZero() })
      .where(eq(adjustments.id, loan.id))
  }

  await notify(
    lines.map((l) => l.employeeId),
    { kind: 'payslip', title: 'Your payslip is ready', body: `Payslip for ${label} has been released.`, link: '/app/payslips' },
    tx,
  )
}
