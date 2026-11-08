import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { attendance, employees, payrollPeriods, payslipEmails } from '../src/db/schema.js'
import { seedDatabase } from '../src/seed/seed.js'
import { manilaDate } from '../src/lib/dates.js'
import { undertimeMinutes, punchInstants } from '../src/services/attendance.js'
import { defaultShift } from '../src/services/schedule.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
let emp: string
let empId: string
let openPeriod: { id: string; start: string; end: string; status: string }
/** Past weekdays inside the open cut-off (filings for them are allowed) */
let days: string[]

const as = (token: string, method: 'get' | 'post' | 'put', path: string, body?: object) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body)
const login = async (email: string, appName: 'apay' | 'azone') =>
  (await request(app).post('/auth/login').send({ email, password: PASSWORD, app: appName })).body.token as string

const daily = async (date: string) =>
  (await as(hr, 'get', `/apay/attendance/daily?date=${date}`)).body.rows.find((r: { employeeId: string }) => r.employeeId === empId)

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = await login('hr@aznar.com', 'apay')
  emp = await login('leonard.forrosuelo@aznar.com', 'azone')
  empId = (await as(emp, 'get', '/azone/me')).body.id
  const periods = (await as(hr, 'get', '/apay/periods')).body as (typeof openPeriod)[]
  openPeriod = periods.find((p) => p.status === 'draft' || p.status === 'computed')!
  const today = manilaDate()
  days = []
  for (let d = openPeriod.start; d < today && d <= openPeriod.end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 864e5).toISOString().slice(0, 10)) {
    if (![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) days.push(d)
  }
})
afterAll(async () => {
  await disconnectDb()
})

describe('undertime detection', () => {
  it('counts the minutes left before the shift end', () => {
    const shift = defaultShift({ shiftStartMinutes: 480 })
    const p = punchInstants('2026-11-03', { timeIn: '08:00', breakOut: null, breakIn: null, timeOut: '15:30' })
    if (!p.ok) throw new Error(p.error)
    expect(undertimeMinutes('2026-11-03', p.value.timeOut, shift)).toBe(shift.endMinutes - (15 * 60 + 30))
    expect(undertimeMinutes('2026-11-03', null, shift)).toBe(0)
  })
})

describe('time filings', () => {
  it('requires structured data for the new filing kinds', async () => {
    const res = await as(emp, 'post', '/azone/requests', { kind: 'no_dtr', details: 'Forgot to punch in' })
    expect(res.status).toBe(400)
    const bad = await as(emp, 'post', '/azone/requests', { kind: 'no_dtr', details: 'Forgot to punch in', data: { date: days[0], timeIn: '8am', timeOut: '17:00' } })
    expect(bad.status).toBe(400)
  })

  it('refuses dates inside a released payroll', async () => {
    const [released] = await db().select().from(payrollPeriods).where(eq(payrollPeriods.status, 'released')).limit(1)
    const res = await as(emp, 'post', '/azone/requests', {
      kind: 'no_dtr',
      details: 'Biometric was down',
      data: { date: released.startDate, timeIn: '08:00', breakOut: null, breakIn: null, timeOut: '17:00' },
    })
    expect(res.status).toBe(409)
  })

  it('refuses future dates for time records', async () => {
    const future = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10)
    const res = await as(emp, 'post', '/azone/requests', { kind: 'undertime', details: 'Doctor appointment', data: { date: future, timeOut: '15:00' } })
    expect(res.status).toBe(400)
  })

  it('No DTR: approving creates the time record and reopens a computed cut-off', async () => {
    if (!days.length) return
    const date = days[0]
    await db().delete(attendance).where(and(eq(attendance.employeeId, empId), eq(attendance.date, date)))
    expect((await as(hr, 'post', `/apay/periods/${openPeriod.id}/compute`)).status).toBe(200)

    const filed = await as(emp, 'post', '/azone/requests', {
      kind: 'no_dtr',
      details: 'Biometric was down',
      data: { date, timeIn: '08:00', breakOut: '12:00', breakIn: '13:00', timeOut: '17:00' },
    })
    expect(filed.status).toBe(201)
    expect(filed.body.data).toMatchObject({ date, timeIn: '08:00' })

    const inbox = (await as(hr, 'get', '/apay/requests')).body.find((r: { id: string }) => r.id === filed.body.id)
    expect(inbox).toMatchObject({ kind: 'no_dtr', startDate: date, endDate: date, filedByHr: false })

    const decided = await as(hr, 'post', `/apay/requests/${filed.body.id}/decision`, { status: 'approved' })
    expect(decided.status).toBe(200)
    expect(decided.body.status).toBe('approved')

    const row = await daily(date)
    expect(row).toMatchObject({ timeIn: '08:00', timeOut: '17:00', source: 'manual' })
    const [p] = await db().select().from(payrollPeriods).where(eq(payrollPeriods.id, openPeriod.id))
    expect(p.status).toBe('draft')
  })

  it('Discrepancy: approving corrects an existing record', async () => {
    if (!days.length) return
    const date = days[0]
    const filed = await as(emp, 'post', '/azone/requests', {
      kind: 'dtr_discrepancy',
      details: 'Time out was not recorded correctly',
      data: { date, timeIn: '08:00', breakOut: null, breakIn: null, timeOut: '18:00' },
    })
    expect(filed.status).toBe(201)
    expect((await as(hr, 'post', `/apay/requests/${filed.body.id}/decision`, { status: 'approved' })).status).toBe(200)
    expect((await daily(date)).timeOut).toBe('18:00')
  })

  it('Undertime: leaving early is detected and deducted with lates', async () => {
    if (days.length < 2) return
    const date = days[1]
    const row = await daily(date)
    const t = punchInstants(date, { timeIn: row.shift.timeIn, breakOut: null, breakIn: null, timeOut: '15:00' })
    if (!t.ok) throw new Error(t.error)
    await db().delete(attendance).where(and(eq(attendance.employeeId, empId), eq(attendance.date, date)))
    await db().insert(attendance).values({ employeeId: empId, date, ...t.value, source: 'manual' })
    const after = await daily(date)
    expect(after.undertimeMinutes).toBeGreaterThan(0)

    // The filing documents the reason; it doesn't remove the deduction
    const filed = await as(emp, 'post', '/azone/requests', { kind: 'undertime', details: 'Doctor appointment', data: { date, timeOut: '15:00' } })
    expect(filed.status).toBe(201)
    expect((await as(hr, 'post', `/apay/requests/${filed.body.id}/decision`, { status: 'approved' })).status).toBe(200)
    expect((await daily(date)).undertimeMinutes).toBe(after.undertimeMinutes)
  })

  it('Official business: the day counts as present with no late or undertime', async () => {
    if (days.length < 2) return
    const date = days[1] // has undertime from the test above
    const filed = await as(emp, 'post', '/azone/requests', {
      kind: 'official_business',
      details: 'Client meeting at the port',
      data: { startDate: date, endDate: date, timeFrom: null, timeTo: null, location: 'Pier 4, Cebu' },
    })
    expect(filed.status).toBe(201)
    expect((await as(hr, 'post', `/apay/requests/${filed.body.id}/decision`, { status: 'approved' })).status).toBe(200)
    expect(await daily(date)).toMatchObject({ status: 'present', officialBusiness: true, lateMinutes: 0, undertimeMinutes: 0 })
  })

  it('Overtime with structured data is approved without re-entering it, at the rate of that day', async () => {
    if (!days.length) return
    const filed = await as(emp, 'post', '/azone/requests', { kind: 'overtime', details: 'Vessel loading ran late', data: { date: days[0], hours: 2 } })
    expect(filed.status).toBe(201)
    const decided = await as(hr, 'post', `/apay/requests/${filed.body.id}/decision`, { status: 'approved' })
    expect(decided.status).toBe(200)
    const holiday = (await as(hr, 'get', '/apay/holidays')).body.find((h: { date: string }) => h.date === days[0])
    const kind = !holiday ? 'regular' : holiday.type === 'regular' ? 'regularHoliday' : 'specialHoliday'
    expect(decided.body.overtime).toMatchObject({ date: days[0], hours: 2, kind })
  })

  it('HR files on behalf (and approves at once); bulk decisions report each result', async () => {
    if (days.length < 3) return
    const onBehalf = await as(hr, 'post', '/apay/requests', {
      employeeId: empId,
      kind: 'no_dtr',
      details: 'Biometric outage',
      data: { date: days[2], timeIn: '08:00', breakOut: null, breakIn: null, timeOut: '17:00' },
      approve: true,
    })
    expect(onBehalf.status).toBe(201)
    expect(onBehalf.body).toMatchObject({ status: 'approved', filedByHr: true })

    const a = await as(emp, 'post', '/azone/requests', { kind: 'undertime', details: 'Family emergency', data: { date: days[2], timeOut: '16:00' } })
    const b = await as(emp, 'post', '/azone/requests', { kind: 'coe', details: 'For a bank loan application' })
    const bulk = await as(hr, 'post', '/apay/requests/decisions', { ids: [a.body.id, b.body.id, onBehalf.body.id], status: 'rejected' })
    expect(bulk.status).toBe(200)
    expect(bulk.body.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true, false])
  })
})

describe('loans', () => {
  it('records loan details and shows the ledger in APAY and AZONE', async () => {
    const created = await as(hr, 'post', '/apay/adjustments', {
      employeeId: empId,
      kind: 'deduction',
      category: 'loan',
      name: 'Company Loan 2026',
      amount: '1000',
      balance: '9000',
      principal: '10000',
      loanType: 'company',
      startDate: '2026-11-01',
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ loanType: 'company', principal: '10000.00', startDate: '2026-11-01' })

    expect((await as(hr, 'post', '/apay/adjustments', { ...created.body, id: undefined, employeeName: undefined, balance: '20000' })).status).toBe(400)

    const ledger = (await as(hr, 'get', `/apay/loans?employeeId=${empId}`)).body
    const loan = ledger.find((l: { id: string }) => l.id === created.body.id)
    expect(loan).toMatchObject({ typeLabel: 'Company Loan', principal: '10000.00', amortization: '1000.00', balance: '9000.00', payments: [] })

    const mine = (await as(emp, 'get', '/azone/loans')).body
    expect(mine.map((l: { id: string }) => l.id)).toContain(created.body.id)
  })
})

describe('payslip emails', () => {
  it('resends for a released payroll and logs each attempt (no SMTP in tests)', async () => {
    const [released] = await db().select().from(payrollPeriods).where(eq(payrollPeriods.status, 'released')).limit(1)
    const res = await as(hr, 'post', `/apay/periods/${released.id}/payslip-emails`, { employeeIds: [empId] })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ sent: 0, failed: 0, notConfigured: 1 })

    const log = (await as(hr, 'get', `/apay/periods/${released.id}/payslip-emails`)).body
    expect(log.configured).toBe(false)
    expect(log.log[0]).toMatchObject({ employeeId: empId, status: 'not_configured', sentBy: expect.any(String) })
    const [e] = await db().select().from(employees).where(eq(employees.id, empId))
    expect(log.log[0].email).toBe(e.email)
    expect((await db().select().from(payslipEmails)).length).toBe(1)
  })

  it('refuses a payroll that isn’t released', async () => {
    expect((await as(hr, 'post', `/apay/periods/${openPeriod.id}/payslip-emails`, {})).status).toBe(409)
  })
})
