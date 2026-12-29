import { Router } from 'express'
import { Decimal } from 'decimal.js'
import { and, eq, inArray, ne } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { adjustments, employeeRecords, employees, finalPays, payEntries, payEntryKinds, type FinalPayItem } from '../db/schema.js'
import { badRequest, conflict, handler, isoDay, notFound, parse, pesoString, uuid } from '../lib/http.js'
import { manilaDate } from '../lib/dates.js'
import { money } from '../lib/money.js'
import { dailyRate, thirteenthMonth } from '../lib/payroll.js'
import { auth, requirePermission } from '../middleware/auth.js'
import { audit, notify } from '../services/core.js'
import { companyOf } from '../lib/company.js'
import { reopenForAttendance } from '../services/payroll.js'
import { leaveBalancesFor } from '../services/leaveBalances.js'
import { yearToDate } from '../services/yearToDate.js'
import { netOf, saveFinalPay } from '../services/finalPay.js'

/** Phase 2B: one-time pay entries, VL conversion, the 13th month report, and clearance & final pay. Mounted under /apay. */
export const specialPayRouter = Router()

const kindLabels: Record<(typeof payEntryKinds)[number], string> = {
  thirteenth_month: '13th Month Pay',
  bonus: 'Bonus',
  leave_conversion: 'Vacation Leave Conversion',
  other_taxable: 'Other Earning (taxable)',
  other_non_taxable: 'Other Earning (non-taxable)',
  deduction: 'Deduction',
}

async function entryRows(periodId: string) {
  const rows = await db()
    .select({ e: payEntries, firstName: employees.firstName, lastName: employees.lastName, department: employees.department, monthlyBasic: employees.monthlyBasic })
    .from(payEntries)
    .innerJoin(employees, eq(employees.id, payEntries.employeeId))
    .where(eq(payEntries.periodId, periodId))
  return rows.map(({ e, firstName, lastName, department, monthlyBasic }) => ({
    id: e.id,
    employeeId: e.employeeId,
    employeeName: `${firstName} ${lastName}`,
    department,
    kind: e.kind,
    kindLabel: kindLabels[e.kind],
    label: e.label,
    // Leave conversion is priced from the current daily rate (final when the payroll is computed)
    amount: e.kind === 'leave_conversion' ? money(dailyRate(monthlyBasic).times(e.days ?? 0)) : money(e.amount),
    days: e.days ?? undefined,
  }))
}

/* ------------------------------ One-time entries ------------------------------ */

specialPayRouter.get(
  '/periods/:id/entries',
  handler(async (req) => entryRows(uuid(req.params.id, 'Payroll period'))),
)

const entrySchema = z
  .object({
    employeeId: z.uuid(),
    kind: z.enum(payEntryKinds),
    label: z.string().trim().min(2).max(80).optional(),
    amount: pesoString.optional(),
    days: z.number().min(0.5).max(365).multipleOf(0.5, 'Use whole or half days').optional(),
  })
  .refine((v) => (v.kind === 'leave_conversion' ? v.days != null : v.amount != null && Number(v.amount) > 0), {
    message: 'Enter the amount (or the days, for leave conversion)',
    path: ['amount'],
  })

specialPayRouter.post(
  '/periods/:id/entries',
  requirePermission('payroll.process'),
  handler(async (req, res) => {
    const periodId = uuid(req.params.id, 'Payroll period')
    const input = parse(entrySchema, req.body)
    const a = auth(req)
    await db().transaction(async (tx) => {
      const period = await reopenForAttendance(periodId, tx)
      const [emp] = await tx
        .select()
        .from(employees)
        .where(and(eq(employees.id, input.employeeId), eq(employees.company, period.company)))
      if (!emp) throw notFound('Employee')
      if (input.kind === 'leave_conversion') {
        const vl = (await leaveBalancesFor([emp.id], period.endDate.slice(0, 4), tx)).get(emp.id)!.find((b) => b.type === 'vacation')!
        if (input.days! > vl.available) throw badRequest(`${emp.firstName} has only ${vl.available} unused vacation leave day(s)`)
      }
      await tx.insert(payEntries).values({
        periodId,
        employeeId: emp.id,
        kind: input.kind,
        label: input.label || kindLabels[input.kind],
        amount: input.amount ?? '0',
        days: input.days ?? null,
        createdById: a.userId,
      })
      await audit(req, `Added ${kindLabels[input.kind].toLowerCase()}`, `${emp.firstName} ${emp.lastName} · ${period.label}`, tx)
    })
    res.status(201)
    return entryRows(periodId)
  }),
)

specialPayRouter.delete(
  '/periods/:id/entries/:entryId',
  requirePermission('payroll.process'),
  handler(async (req) => {
    const periodId = uuid(req.params.id, 'Payroll period')
    const entryId = uuid(req.params.entryId, 'Entry')
    await db().transaction(async (tx) => {
      const period = await reopenForAttendance(periodId, tx)
      const [gone] = await tx
        .delete(payEntries)
        .where(and(eq(payEntries.id, entryId), eq(payEntries.periodId, periodId)))
        .returning()
      if (!gone) throw notFound('Entry')
      await audit(req, `Removed ${kindLabels[gone.kind].toLowerCase()}`, `${gone.label} · ${period.label}`, tx)
    })
    return entryRows(periodId)
  }),
)

/** Convert everyone's unused vacation leave to cash in this payroll (checklist #40). `maxDays` caps it per employee. */
specialPayRouter.post(
  '/periods/:id/entries/convert-vl',
  requirePermission('payroll.process'),
  handler(async (req) => {
    const periodId = uuid(req.params.id, 'Payroll period')
    const { maxDays, employeeIds } = parse(
      z.object({ maxDays: z.number().min(0.5).max(365).optional(), employeeIds: z.array(z.uuid()).optional() }),
      req.body ?? {},
    )
    const a = auth(req)
    const added = await db().transaction(async (tx) => {
      const period = await reopenForAttendance(periodId, tx)
      const staff = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(and(eq(employees.company, period.company), ne(employees.status, 'resigned'), employeeIds ? inArray(employees.id, employeeIds) : undefined))
      const balances = await leaveBalancesFor(
        staff.map((s) => s.id),
        period.endDate.slice(0, 4),
        tx,
      )
      let n = 0
      for (const s of staff) {
        const vl = balances.get(s.id)?.find((b) => b.type === 'vacation')
        const days = Math.min(vl?.available ?? 0, maxDays ?? Infinity)
        if (days <= 0) continue
        await tx.insert(payEntries).values({ periodId, employeeId: s.id, kind: 'leave_conversion', label: kindLabels.leave_conversion, days, createdById: a.userId })
        n++
      }
      await audit(req, 'Converted unused vacation leave', `${n} employee(s) · ${period.label}`, tx)
      return n
    })
    return { added, entries: await entryRows(periodId) }
  }),
)

/* -------------------------------- 13th month -------------------------------- */

/** 13th month per employee for a year (checklist #41): basic earned ÷ 12, what's paid, and what's still due. */
specialPayRouter.get(
  '/thirteenth-month',
  handler(async (req) => {
    const { year } = parse(z.object({ year: z.string().regex(/^\d{4}$/).default(manilaDate().slice(0, 4)) }), req.query)
    const staff = await db().select().from(employees).where(eq(employees.company, companyOf(req)))
    const ytd = await yearToDate(
      staff.map((e) => e.id),
      year,
    )
    return staff
      .map((e) => {
        const t = ytd.get(e.id)!
        const accrued = thirteenthMonth(t.basicEarned)
        return {
          employeeId: e.id,
          employeeNo: e.employeeNo,
          name: `${e.firstName} ${e.lastName}`,
          department: e.department,
          status: e.status,
          cutoffs: t.cutoffs,
          basicEarned: t.basicEarned,
          accrued,
          paid: t.thirteenthPaid,
          due: money(Decimal.max(new Decimal(accrued).minus(t.thirteenthPaid), 0)),
        }
      })
      .filter((r) => r.cutoffs > 0 || r.status !== 'resigned')
      .sort((a, b) => a.name.localeCompare(b.name))
  }),
)

/* ---------------------------- Clearance & final pay ---------------------------- */

const finalPayView = (f: typeof finalPays.$inferSelect) => ({
  id: f.id,
  employeeId: f.employeeId,
  separationDate: f.separationDate,
  status: f.status,
  earnings: f.earnings,
  deductions: f.deductions,
  clearance: f.clearance,
  basis: f.basis,
  netPay: money(f.netPay),
  approvedBy: f.approvedBy ?? undefined,
  releasedAt: f.releasedAt?.toISOString(),
  updatedAt: f.updatedAt.toISOString(),
})

specialPayRouter.get(
  '/final-pays',
  handler(async (req) => {
    const rows = await db()
      .select({ f: finalPays, firstName: employees.firstName, lastName: employees.lastName, department: employees.department })
      .from(finalPays)
      .innerJoin(employees, eq(employees.id, finalPays.employeeId))
      .where(eq(employees.company, companyOf(req)))
    return rows.map(({ f, firstName, lastName, department }) => ({ ...finalPayView(f), employeeName: `${firstName} ${lastName}`, department }))
  }),
)

specialPayRouter.get(
  '/employees/:id/final-pay',
  handler(async (req) => {
    const [f] = await db()
      .select()
      .from(finalPays)
      .where(eq(finalPays.employeeId, uuid(req.params.id, 'Employee')))
    return f ? finalPayView(f) : null
  }),
)

const separationReasons = ['resignation', 'end_of_contract', 'termination', 'retirement', 'redundancy', 'death', 'other'] as const

/** Start (or recompute) the final pay: sets the separation date and builds the statement and clearance checklist. */
specialPayRouter.post(
  '/employees/:id/final-pay',
  requirePermission('payroll.process'),
  handler(async (req) => {
    const employeeId = uuid(req.params.id, 'Employee')
    const { separationDate, separationReason } = parse(z.object({ separationDate: isoDay, separationReason: z.enum(separationReasons).optional() }), req.body)
    const f = await db().transaction(async (tx) => {
      const [e] = await tx.select().from(employees).where(eq(employees.id, employeeId))
      if (!e) throw notFound('Employee')
      await tx
        .update(employees)
        .set({ separationDate, ...(separationReason ? { separationReason } : {}) })
        .where(eq(employees.id, employeeId))
      const row = await saveFinalPay(employeeId, separationDate, tx)
      await audit(req, 'Computed final pay', `${e.firstName} ${e.lastName} · last day ${separationDate}`, tx)
      return row
    })
    return finalPayView(f)
  }),
)

const finalItem = z.object({
  key: z.string().min(1).max(80),
  label: z.string().trim().min(2).max(120),
  amount: pesoString,
  note: z.string().max(300).optional(),
  included: z.boolean(),
})

/** HR edits a draft: untick items, add their own earnings/deductions (key manual_*), tick clearance steps. */
specialPayRouter.put(
  '/employees/:id/final-pay',
  requirePermission('payroll.process'),
  handler(async (req) => {
    const employeeId = uuid(req.params.id, 'Employee')
    const input = parse(
      z.object({
        earnings: z.array(finalItem).max(60),
        deductions: z.array(finalItem).max(60),
        clearance: z.array(z.object({ key: z.string().min(1).max(80), label: z.string().trim().min(2).max(160), done: z.boolean(), note: z.string().max(300).optional() })).max(60),
      }),
      req.body,
    )
    const f = await db().transaction(async (tx) => {
      const [cur] = await tx.select().from(finalPays).where(eq(finalPays.employeeId, employeeId)).for('update')
      if (!cur) throw notFound('Final pay')
      // Only clearance can still change after approval (e.g. the last asset comes back)
      if (cur.status === 'released') throw conflict('This final pay is already released')
      const sameItems = (a: FinalPayItem[], b: FinalPayItem[]) => JSON.stringify(a) === JSON.stringify(b)
      if (cur.status === 'approved' && (!sameItems(cur.earnings, input.earnings) || !sameItems(cur.deductions, input.deductions)))
        throw conflict('An approved final pay can’t change — return it to draft first')
      // Computed items keep their amounts; HR can only untick them
      const merge = (old: FinalPayItem[], next: FinalPayItem[]) =>
        next
          .map((n) => {
            const o = old.find((x) => x.key === n.key)
            if (o && !o.key.startsWith('manual_')) return { ...o, included: n.included }
            return n.key.startsWith('manual_') ? n : null
          })
          .filter((x): x is FinalPayItem => !!x)
      const earnings = merge(cur.earnings, input.earnings)
      const deductions = merge(cur.deductions, input.deductions)
      const [row] = await tx
        .update(finalPays)
        .set({ earnings, deductions, clearance: input.clearance, netPay: netOf(earnings, deductions) })
        .where(eq(finalPays.id, cur.id))
        .returning()
      return row
    })
    return finalPayView(f)
  }),
)

/**
 * draft → approved (locks the figures; clearance must be complete) → released (settles loans, ends allowances,
 * marks the employee resigned and notifies them). approved → draft reopens it.
 */
specialPayRouter.post(
  '/employees/:id/final-pay/status',
  requirePermission('payroll.approve'),
  handler(async (req) => {
    const employeeId = uuid(req.params.id, 'Employee')
    const { status } = parse(z.object({ status: z.enum(['draft', 'approved', 'released']) }), req.body)
    const a = auth(req)
    const f = await db().transaction(async (tx) => {
      const [cur] = await tx.select().from(finalPays).where(eq(finalPays.employeeId, employeeId)).for('update')
      if (!cur) throw notFound('Final pay')
      const [e] = await tx.select().from(employees).where(eq(employees.id, employeeId))
      const allowed: Record<string, string[]> = { draft: ['approved'], approved: ['draft', 'released'] }
      if (!allowed[cur.status]?.includes(status)) throw conflict(`Cannot move final pay from ${cur.status} to ${status}`)
      if (status === 'approved' && cur.clearance.some((c) => !c.done)) throw badRequest('Finish the clearance checklist before approving')
      const patch: Partial<typeof finalPays.$inferInsert> = { status }
      if (status === 'approved') patch.approvedBy = a.name
      if (status === 'draft') patch.approvedBy = null
      if (status === 'released') {
        patch.releasedAt = new Date()
        // Loan balances deducted in the final pay are settled; allowances stop
        const settled = cur.deductions.filter((d) => d.included && d.key.startsWith('loan_')).map((d) => d.key.slice(5))
        if (settled.length) await tx.update(adjustments).set({ balance: '0.00', active: false }).where(inArray(adjustments.id, settled))
        await tx.update(adjustments).set({ active: false }).where(eq(adjustments.employeeId, employeeId))
        await tx.update(employees).set({ status: 'resigned' }).where(eq(employees.id, employeeId))
        await tx.insert(employeeRecords).values({
          employeeId,
          kind: 'movement',
          auto: true,
          createdById: a.userId,
          data: { effectiveDate: cur.separationDate, type: 'separation', details: `Separated (${e?.separationReason || 'reason not set'}); final pay released`, remarks: '' },
        })
        await notify([employeeId], { kind: 'payslip', title: 'Your final pay is released', body: `Net final pay: ₱${money(cur.netPay)}. Contact HR for your documents.`, link: '/app/payslips' }, tx)
      }
      const [row] = await tx.update(finalPays).set(patch).where(eq(finalPays.id, cur.id)).returning()
      await audit(req, `Final pay ${status}`, e ? `${e.firstName} ${e.lastName}` : employeeId, tx)
      return row
    })
    return finalPayView(f)
  }),
)

/** Drop a draft final pay (e.g. the resignation was withdrawn); the employee goes back on the regular payroll. */
specialPayRouter.delete(
  '/employees/:id/final-pay',
  requirePermission('payroll.process'),
  handler(async (req, res) => {
    const employeeId = uuid(req.params.id, 'Employee')
    await db().transaction(async (tx) => {
      const [gone] = await tx
        .delete(finalPays)
        .where(and(eq(finalPays.employeeId, employeeId), eq(finalPays.status, 'draft')))
        .returning()
      if (!gone) throw conflict('Only a draft final pay can be removed')
      await tx.update(employees).set({ separationDate: null, separationReason: '' }).where(eq(employees.id, employeeId))
      await audit(req, 'Removed final pay draft', employeeId, tx)
    })
    res.status(204).end()
  }),
)



