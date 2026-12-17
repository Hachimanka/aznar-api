import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { eq } from 'drizzle-orm'
import { Decimal } from 'decimal.js'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { adjustments, employees } from '../src/db/schema.js'
import { seedDatabase } from '../src/seed/seed.js'
import { annualIncomeTax, computeCutoff, splitExempt, thirteenthMonth } from '../src/lib/payroll.js'
import { extraEarnings } from '../src/services/payroll.js'
import { manilaDate } from '../src/lib/dates.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
const as = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) =>
  request(app)[method](path).set('Authorization', `Bearer ${hr}`).send(body)

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await request(app).post('/auth/login').send({ email: 'hr@aznar.com', password: PASSWORD, app: 'apay' })).body.token
})
afterAll(async () => {
  await disconnectDb()
})

const ytd0 = {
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
}
const entry = (kind: string, amount: string, days?: number) =>
  ({ id: `e-${kind}`, periodId: 'p', employeeId: 'x', kind, label: kind, amount, days: days ?? null, createdById: null, createdAt: new Date() }) as never

describe('special pay rules', () => {
  it('13th month = basic earned ÷ 12; annual tax follows TRAIN', () => {
    expect(thirteenthMonth('300000')).toBe('25000.00')
    expect(annualIncomeTax('250000')).toBe('0.00')
    expect(annualIncomeTax('500000')).toBe('42500.00') // 22,500 + 20% × 100,000
    expect(splitExempt('100', '30')).toEqual({ exempt: '30.00', taxable: '70.00' })
  })

  it('exempt one-time pay adds to gross but not to taxable income', () => {
    const base = {
      monthlyBasic: '30000',
      deMinimis: '0',
      taxableAllowances: '0',
      absentDays: 0,
      unpaidLeaveDays: 0,
      lateMinutes: 0,
      overtime: [],
      otherDeductions: [],
    }
    const plain = computeCutoff(base)
    const extra = computeCutoff({ ...base, extraEarnings: '30000', extraExempt: '30000' })
    expect(new Decimal(extra.grossPay).minus(plain.grossPay).toFixed(2)).toBe('30000.00')
    expect(extra.taxableIncome).toBe(plain.taxableIncome)
    const taxed = computeCutoff({ ...base, extraEarnings: '30000', extraExempt: '10000' })
    expect(new Decimal(taxed.taxableIncome).minus(plain.taxableIncome).toFixed(2)).toBe('20000.00')
  })

  it('adds the 13th month in December and caps the ₱90,000 exemption with bonuses', () => {
    const r = extraEarnings({
      employee: { monthlyBasic: '50000' },
      ytd: { ...ytd0, basicEarned: '575000.00', benefitsExempt: '0.00' },
      entries: [entry('bonus', '60000')],
      basicEarnedNow: '25000.00',
      thirteenthHere: true,
    })
    const [th, bonus] = r.items
    expect(th).toMatchObject({ kind: 'thirteenth_month', amount: '50000.00', exempt: '50000.00' })
    expect(bonus).toMatchObject({ kind: 'bonus', amount: '60000.00', exempt: '40000.00' })
    expect(r.total).toBe('110000.00')
    expect(r.exempt).toBe('90000.00')
  })

  it('treats up to 10 converted VL days a year as non-taxable', () => {
    const r = extraEarnings({
      employee: { monthlyBasic: '26100' }, // daily rate 1,200
      ytd: { ...ytd0, vlExemptDays: 4 },
      entries: [entry('leave_conversion', '0', 8)],
      basicEarnedNow: '0',
      thirteenthHere: false,
    })
    expect(r.items[0]).toMatchObject({ amount: '9600.00', exempt: '7200.00', days: 8 })
  })
})

describe('one-time entries API', () => {
  it('adds a bonus to the open payroll and shows it on the payslip', async () => {
    const periods = (await as('get', '/apay/periods')).body as { id: string; status: string }[]
    const open = periods.find((p) => p.status === 'draft' || p.status === 'computed')!
    const emp = (await as('get', '/apay/employees')).body.find((e: { status: string }) => e.status === 'active')

    expect((await as('post', `/apay/periods/${open.id}/entries`, { employeeId: emp.id, kind: 'bonus', amount: '0' })).status).toBe(400)
    const added = await as('post', `/apay/periods/${open.id}/entries`, { employeeId: emp.id, kind: 'bonus', label: 'Performance Bonus', amount: '5000' })
    expect(added.status).toBe(201)
    expect(added.body[0]).toMatchObject({ kind: 'bonus', label: 'Performance Bonus', amount: '5000.00' })

    expect((await as('post', `/apay/periods/${open.id}/compute`)).status).toBe(200)
    const line = (await as('get', `/apay/periods/${open.id}/lines`)).body.find((l: { employeeId: string }) => l.employeeId === emp.id)
    const bonusItem = line.extraItems.find((i: { kind: string; label: string }) => i.kind === 'bonus' && i.label === 'Performance Bonus')
    expect(bonusItem).toMatchObject({ label: 'Performance Bonus', kind: 'bonus', amount: '5000.00', exempt: '5000.00' })
    const nonBonusExtra = line.extraItems
      .filter((i: { kind: string; label: string }) => !(i.kind === 'bonus' && i.label === 'Performance Bonus'))
      .reduce((sum: number, i: { amount: string }) => sum + Number(i.amount), 0)
    expect(Number(line.extraEarnings)).toBeCloseTo(5000 + nonBonusExtra, 2)

    // Removing it sends the computed payroll back to draft
    expect((await as('delete', `/apay/periods/${open.id}/entries/${added.body[0].id}`)).status).toBe(200)
    expect((await as('get', `/apay/periods/${open.id}`)).body.status).toBe('draft')
  })

  it('converts unused VL, refuses more days than are left, and the balance goes down', async () => {
    const periods = (await as('get', '/apay/periods')).body as { id: string; status: string }[]
    const open = periods.find((p) => p.status === 'draft' || p.status === 'computed')!
    const emp = (await as('get', '/apay/employees')).body.find((e: { status: string }) => e.status === 'active')
    expect((await as('post', `/apay/periods/${open.id}/entries`, { employeeId: emp.id, kind: 'leave_conversion', days: 400 })).status).toBe(400)
    const conv = await as('post', `/apay/periods/${open.id}/entries/convert-vl`, { maxDays: 2, employeeIds: [emp.id] })
    expect(conv.status).toBe(200)
    expect(conv.body.added).toBe(1)
    expect(conv.body.entries.find((x: { kind: string }) => x.kind === 'leave_conversion')).toMatchObject({ days: 2 })
  })

  it('reports the 13th month accrued per employee', async () => {
    const rows = (await as('get', `/apay/thirteenth-month?year=${manilaDate().slice(0, 4)}`)).body
    expect(rows.length).toBeGreaterThan(0)
    const r = rows.find((x: { cutoffs: number }) => x.cutoffs > 0)
    expect(r.accrued).toBe(new Decimal(r.basicEarned).div(12).toFixed(2))
  })
})

describe('clearance & final pay', () => {
  it('computes, edits, needs clearance, releases and drops the employee from payroll', async () => {
    const emp = (await as('get', '/apay/employees')).body.filter((e: { status: string }) => e.status === 'active')[3]
    await db().insert(adjustments).values({ employeeId: emp.id, kind: 'deduction', category: 'loan', name: 'Cash Advance', amount: '500', balance: '1500', loanType: 'cash_advance' })

    const today = manilaDate()
    const f = await as('post', `/apay/employees/${emp.id}/final-pay`, { separationDate: today, separationReason: 'resignation' })
    expect(f.status).toBe(200)
    expect(f.body.status).toBe('draft')
    const keys = f.body.earnings.map((x: { key: string }) => x.key)
    expect(keys).toContain('thirteenth')
    expect(f.body.deductions.find((d: { label: string }) => d.label === 'Loan balance: Cash Advance')).toMatchObject({ amount: '1500.00' })
    expect(f.body.clearance.length).toBeGreaterThanOrEqual(5)

    // HR adds a charge and can't change computed amounts
    const edited = await as('put', `/apay/employees/${emp.id}/final-pay`, {
      earnings: f.body.earnings.map((x: object) => ({ ...x, amount: '999999' })),
      deductions: [...f.body.deductions, { key: 'manual_laptop', label: 'Unreturned charger', amount: '1200', included: true }],
      clearance: f.body.clearance,
    })
    expect(edited.status).toBe(200)
    expect(edited.body.earnings.map((x: { amount: string }) => x.amount)).toEqual(f.body.earnings.map((x: { amount: string }) => x.amount))
    expect(new Decimal(f.body.netPay).minus(edited.body.netPay).toFixed(2)).toBe('1200.00')

    expect((await as('post', `/apay/employees/${emp.id}/final-pay/status`, { status: 'approved' })).status).toBe(400)
    await as('put', `/apay/employees/${emp.id}/final-pay`, {
      earnings: edited.body.earnings,
      deductions: edited.body.deductions,
      clearance: edited.body.clearance.map((c: object) => ({ ...c, done: true })),
    })
    expect((await as('post', `/apay/employees/${emp.id}/final-pay/status`, { status: 'approved' })).body.status).toBe('approved')
    expect((await as('post', `/apay/employees/${emp.id}/final-pay/status`, { status: 'released' })).body.status).toBe('released')

    const [e] = await db().select().from(employees).where(eq(employees.id, emp.id))
    expect(e).toMatchObject({ status: 'resigned', separationDate: today, separationReason: 'resignation' })
    const loans = await db().select().from(adjustments).where(eq(adjustments.employeeId, emp.id))
    expect(loans.every((l) => !l.active)).toBe(true)
    expect(loans.find((l) => l.name === 'Cash Advance')?.balance).toBe('0.00')

    const periods = (await as('get', '/apay/periods')).body as { id: string; status: string }[]
    const open = periods.find((p) => p.status === 'draft' || p.status === 'computed')!
    await as('post', `/apay/periods/${open.id}/compute`)
    const lines = (await as('get', `/apay/periods/${open.id}/lines`)).body
    expect(lines.some((l: { employeeId: string }) => l.employeeId === emp.id)).toBe(false)
  })
})
