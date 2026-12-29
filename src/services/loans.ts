import { Decimal } from 'decimal.js'
import { and, asc, desc, eq, inArray, or, isNotNull } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { adjustments, employees, payrollLines, payrollPeriods, type Company } from '../db/schema.js'
import { money } from '../lib/money.js'

/**
 * Loans (checklist #37, #78): deductions with a running balance. The payment history comes from released payslips —
 * each payslip deduction carries the loan's id (lines computed before that are matched by name).
 */

export const loanTypeLabels = {
  sss: 'SSS Loan',
  pagibig: 'Pag-IBIG Loan',
  company: 'Company Loan',
  cash_advance: 'Cash Advance',
  other: 'Other Loan',
} as const

type Adjustment = typeof adjustments.$inferSelect

const isLoan = (a: Adjustment) => a.kind === 'deduction' && (a.category === 'loan' || a.balance != null)

/** Loans of the given employees (all employees when omitted), with their payments, newest loan first. */
export async function loanLedger(employeeIds?: string[], company?: Company, q: Exec = db()) {
  if (employeeIds && !employeeIds.length) return []
  const list = (
    await q
      .select()
      .from(adjustments)
      .where(
        and(
          eq(adjustments.kind, 'deduction'),
          or(eq(adjustments.category, 'loan'), isNotNull(adjustments.balance)),
          employeeIds ? inArray(adjustments.employeeId, employeeIds) : undefined,
          company ? inArray(adjustments.employeeId, q.select({ id: employees.id }).from(employees).where(eq(employees.company, company))) : undefined,
        ),
      )
      .orderBy(desc(adjustments.createdAt))
  ).filter(isLoan)
  if (!list.length) return []

  const lines = await q
    .select({
      employeeId: payrollLines.employeeId,
      deductionItems: payrollLines.deductionItems,
      periodId: payrollPeriods.id,
      label: payrollPeriods.label,
      payDate: payrollPeriods.payDate,
    })
    .from(payrollLines)
    .innerJoin(payrollPeriods, eq(payrollPeriods.id, payrollLines.periodId))
    .where(
      and(
        eq(payrollPeriods.status, 'released'),
        inArray(payrollLines.employeeId, [...new Set(list.map((l) => l.employeeId))]),
      ),
    )
    .orderBy(asc(payrollPeriods.payDate))

  return list.map((loan) => {
    const payments = lines
      .filter((l) => l.employeeId === loan.employeeId)
      .flatMap((l) => {
        const item = l.deductionItems.find((d) => d.adjustmentId === loan.id) ?? l.deductionItems.find((d) => !d.adjustmentId && d.label === loan.name)
        return item ? [{ periodId: l.periodId, period: l.label, payDate: l.payDate, amount: money(item.amount) }] : []
      })
      // A name match before the loan existed belongs to an older loan with the same name
      .filter((p) => !loan.startDate || p.payDate >= loan.startDate)
    const paid = payments.reduce((s, p) => s.plus(p.amount), new Decimal(0))
    return {
      id: loan.id,
      employeeId: loan.employeeId,
      name: loan.name,
      loanType: loan.loanType ?? 'other',
      typeLabel: loanTypeLabels[loan.loanType ?? 'other'],
      principal: loan.principal != null ? money(loan.principal) : undefined,
      amortization: money(loan.amount),
      balance: loan.balance != null ? money(loan.balance) : undefined,
      totalPaid: money(paid),
      startDate: loan.startDate ?? undefined,
      active: loan.active,
      payments: payments.reverse(),
    }
  })
}

export type LoanView = Awaited<ReturnType<typeof loanLedger>>[number]

/** One employee's loans (AZONE read-only view). */
export const loansOf = (employeeId: string, q?: Exec) => loanLedger([employeeId], undefined, q)
