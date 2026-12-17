import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { attendance, employees, holidays, payrollPeriods } from '../src/db/schema.js'
import { seedDatabase } from '../src/seed/seed.js'
import { computeCutoff, dailyRate, hourlyRate, holidayDayRate } from '../src/lib/payroll.js'
import { dayType, defaultShift, nightHours, type Shift } from '../src/services/schedule.js'
import { punchInstants } from '../src/services/attendance.js'
import { OFFICIAL_HOLIDAYS } from '../src/lib/holidays.js'
import { Decimal } from 'decimal.js'

/* ------------------------------- Engine rules ------------------------------- */

const base = {
  monthlyBasic: '26100.00', // daily = 26100 × 12 / 261 = 1200.00, hourly = 150.00
  deMinimis: '0',
  taxableAllowances: '0',
  absentDays: 0,
  unpaidLeaveDays: 0,
  lateMinutes: 0,
  overtime: [],
  otherDeductions: [],
}

describe('rates (261-day factor)', () => {
  it('derives daily and hourly rates from the monthly basic', () => {
    expect(dailyRate('26100.00').toFixed(2)).toBe('1200.00')
    expect(hourlyRate('26100.00').toFixed(2)).toBe('150.00')
  })
})

describe('holiday and rest-day pay', () => {
  it('pays monthly-paid staff only the premium on holidays (basic already covers them), and rest days in full', () => {
    expect(holidayDayRate('regular', 'monthly').toString()).toBe('1')
    expect(holidayDayRate('special', 'monthly').toString()).toBe('0.3')
    expect(holidayDayRate('rest', 'monthly').toString()).toBe('1.3')
    expect(holidayDayRate('regular_rest', 'monthly').toString()).toBe('2.6')
    expect(holidayDayRate('regular', 'daily').toString()).toBe('2')
  })

  it('worked regular holiday, 8 hours, monthly-paid → +100% of the daily rate', () => {
    const r = computeCutoff({ ...base, dayWork: [{ type: 'regular', hours: 8 }] })
    expect(r.basicPay).toBe('13050.00')
    expect(r.holidayPay).toBe('1200.00')
    expect(r.grossPay).toBe('14250.00')
  })

  it('worked special day 8h → +30%; rest day 8h → 130%', () => {
    expect(computeCutoff({ ...base, dayWork: [{ type: 'special', hours: 8 }] }).holidayPay).toBe('360.00')
    expect(computeCutoff({ ...base, dayWork: [{ type: 'rest', hours: 8 }] }).holidayPay).toBe('1560.00')
  })

  it('daily-paid: paid for days present, paid leave and unworked regular holidays; worked holidays in full', () => {
    const r = computeCutoff({
      ...base,
      payBasis: 'daily',
      absentDays: 2, // not paid, but not deducted either
      daysPresent: 8,
      paidLeaveDays: 1,
      unworkedRegularHolidays: 1,
      dayWork: [{ type: 'regular', hours: 8 }],
    })
    expect(r.basicPay).toBe('12000.00') // 10 days × 1200
    expect(r.absencesDeduction).toBe('0.00')
    expect(r.holidayPay).toBe('2400.00') // 200%
    expect(r.grossPay).toBe('14400.00')
  })
})

describe('night differential (110%)', () => {
  it('adds 10% of the basic hourly rate per night hour', () => {
    const r = computeCutoff({ ...base, nightHours: 8 })
    expect(r.nightDiffPay).toBe('120.00') // 8 × 150 × 0.10
    expect(r.grossPay).toBe('13170.00')
  })
})

describe('overtime at the rate of the day it was worked', () => {
  it('ordinary 125%, rest day / special 169%, regular holiday 260%, regular holiday on rest day 338%', () => {
    const ot = (day: 'ordinary' | 'rest' | 'special' | 'regular' | 'regular_rest') =>
      computeCutoff({ ...base, overtime: [{ kind: 'regular', hours: 1, day }] }).overtimePay
    expect(ot('ordinary')).toBe('187.50')
    expect(ot('rest')).toBe('253.50')
    expect(ot('special')).toBe('253.50')
    expect(ot('regular')).toBe('390.00')
    expect(ot('regular_rest')).toBe('507.00')
  })
})

/* ---------------------------- Calendar & punches ---------------------------- */

describe('day types and night hours', () => {
  const day: Shift = defaultShift({ shiftStartMinutes: 480 })
  const cal = new Map([
    ['2026-12-25', 'regular' as const],
    ['2026-12-26', 'special' as const],
  ])
  it('classifies days by the holiday calendar and the shift’s rest days', () => {
    expect(dayType('2026-12-24', day, cal)).toBe('ordinary') // Thu
    expect(dayType('2026-12-25', day, cal)).toBe('regular') // Fri
    expect(dayType('2026-12-26', day, cal)).toBe('special_rest') // Sat
    expect(dayType('2026-12-27', day, cal)).toBe('rest') // Sun
    expect(dayType('2026-12-26', { ...day, restDays: [0] }, cal)).toBe('special')
  })

  const punches = (date: string, timeIn: string, breakOut: string | null, breakIn: string | null, timeOut: string) => {
    const r = punchInstants(date, { timeIn, breakOut, breakIn, timeOut })
    if (!r.ok) throw new Error(r.error)
    return r.value
  }
  it('counts 10 PM – 6 AM hours, across midnight, minus a break in that window', () => {
    expect(nightHours('2026-11-02', punches('2026-11-02', '08:00', '12:00', '13:00', '17:00'))).toBe(0)
    expect(nightHours('2026-11-02', punches('2026-11-02', '22:00', '02:00', '03:00', '07:00'))).toBe(7) // 8 night hours − 1h break
    expect(nightHours('2026-11-02', punches('2026-11-02', '14:00', null, null, '23:30'))).toBe(1.5)
    expect(nightHours('2026-11-02', punches('2026-11-02', '04:00', null, null, '12:00'))).toBe(2)
  })
})

describe('official holiday list', () => {
  it('has unique dates, each a known type', () => {
    expect(new Set(OFFICIAL_HOLIDAYS.map((h) => h.date)).size).toBe(OFFICIAL_HOLIDAYS.length)
    expect(OFFICIAL_HOLIDAYS.filter((h) => h.date.startsWith('2026') && h.type === 'regular')).toHaveLength(10)
    expect(OFFICIAL_HOLIDAYS.filter((h) => h.date.startsWith('2027') && h.type === 'regular')).toHaveLength(10)
  })
})

/* ------------------------------- API & payroll ------------------------------- */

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

describe('holiday calendar API', () => {
  it('is pre-loaded and AZONE sees the upcoming ones', async () => {
    const list = (await as('get', '/apay/holidays')).body
    expect(list.length).toBe(OFFICIAL_HOLIDAYS.length)
    expect((await as('post', '/apay/holidays/load-official')).body).toEqual({ added: 0 })
  })

  it('adds, edits and removes holidays, and refuses duplicates', async () => {
    expect((await as('post', '/apay/holidays', { date: '2027-07-27', name: 'Local Founding Day', type: 'special' })).status).toBe(201)
    expect((await as('post', '/apay/holidays', { date: '2027-07-27', name: 'Again', type: 'special' })).status).toBe(409)
    const edit = await as('put', '/apay/holidays/2027-07-27', { date: '2027-07-28', name: 'Local Founding Day', type: 'regular' })
    expect(edit.body).toEqual({ date: '2027-07-28', name: 'Local Founding Day', type: 'regular' })
    expect((await as('delete', '/apay/holidays/2027-07-28')).status).toBe(204)
    expect((await as('delete', '/apay/holidays/2027-07-28')).status).toBe(404)
  })

  it('won’t change holidays inside a released payroll', async () => {
    const [released] = await db().select().from(payrollPeriods).where(eq(payrollPeriods.status, 'released')).limit(1)
    const res = await as('post', '/apay/holidays', { date: released.startDate, name: 'Too late', type: 'special' })
    expect(res.status).toBe(409)
  })
})

describe('shifts API', () => {
  it('lists the seeded shifts with how many employees use each', async () => {
    const list = (await as('get', '/apay/shifts')).body
    expect(list.map((s: { code: string }) => s.code)).toEqual(['DAY', 'MID', 'NIGHT', 'SIX'])
    expect(list[2]).toMatchObject({ startMinutes: 1320, endMinutes: 420, restDays: [0, 6], employees: 0 })
  })

  it('validates and refuses duplicate codes; won’t delete a shift in use', async () => {
    expect((await as('post', '/apay/shifts', { code: 'x y', name: 'Bad', startMinutes: 0, endMinutes: 60, breakMinutes: 0, restDays: [] })).status).toBe(400)
    expect((await as('post', '/apay/shifts', { code: 'day', name: 'Dup', startMinutes: 0, endMinutes: 480, breakMinutes: 0, restDays: [] })).status).toBe(409)
    const created = await as('post', '/apay/shifts', { code: 'g1', name: 'Graveyard', startMinutes: 1380, endMinutes: 480, breakMinutes: 60, restDays: [0] })
    expect(created.status).toBe(201)
    expect(created.body.code).toBe('G1')

    const emp = (await as('get', '/apay/employees')).body[0]
    const full = (await as('get', `/apay/employees/${emp.id}`)).body
    expect((await as('put', `/apay/employees/${emp.id}`, { ...full, shiftId: created.body.id })).status).toBe(200)
    expect((await as('delete', `/apay/shifts/${created.body.id}`)).status).toBe(409)
    await as('put', `/apay/employees/${emp.id}`, { ...full, shiftId: null })
    expect((await as('delete', `/apay/shifts/${created.body.id}`)).status).toBe(204)
  })
})

describe('payroll uses the calendar, shifts and night hours', () => {
  it('pays a worked regular holiday and night hours on the computed payslip', async () => {
    // The open (draft) cut-off and one employee
    const periods = (await as('get', '/apay/periods')).body as { id: string; start: string; end: string; status: string }[]
    const open = periods.find((p) => p.status === 'draft' || p.status === 'computed')!
    const emp = (await as('get', '/apay/employees')).body.find((e: { status: string }) => e.status === 'active')
    const full = (await as('get', `/apay/employees/${emp.id}`)).body

    // Make the cut-off's first weekday a regular holiday and give the employee a 22:00–07:00 shift there
    let date = open.start
    while ([0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())) date = new Date(Date.parse(`${date}T00:00:00Z`) + 864e5).toISOString().slice(0, 10)
    await db().delete(holidays).where(eq(holidays.date, date))
    expect((await as('post', '/apay/holidays', { date, name: 'Test Regular Holiday', type: 'regular' })).status).toBe(201)
    const night = (await as('get', '/apay/shifts')).body.find((s: { code: string }) => s.code === 'NIGHT')
    await as('put', `/apay/employees/${emp.id}`, { ...full, shiftId: night.id })
    const t = punchInstants(date, { timeIn: '22:00', breakOut: '02:00', breakIn: '03:00', timeOut: '07:00' })
    if (!t.ok) throw new Error(t.error)
    await db().delete(attendance).where(eq(attendance.employeeId, emp.id))
    await db().insert(attendance).values({ employeeId: emp.id, date, ...t.value, source: 'manual' })

    expect((await as('post', `/apay/periods/${open.id}/compute`)).status).toBe(200)
    const line = (await as('get', `/apay/periods/${open.id}/lines`)).body.find((l: { employeeId: string }) => l.employeeId === emp.id)
    const [e] = await db().select().from(employees).where(eq(employees.id, emp.id))
    const hourly = hourlyRate(e.monthlyBasic)
    // 8 hours on a regular holiday: monthly-paid premium = +100% → 8 × hourly
    expect(line.holidayPay).toBe(hourly.times(8).toFixed(2))
    // 7 night hours × 10% of hourly
    expect(line.nightDiffPay).toBe(hourly.times(7).times('0.10').toDecimalPlaces(2).toFixed(2))
    // Gross adds them in (the test wiped this employee's other punches, so past workdays count as absences;
    // in December, auto-computed 13th month pay is included in extraEarnings as well)
    const expected = new Decimal(line.basicPay)
      .minus(line.absencesDeduction)
      .minus(line.lateDeduction)
      .plus(line.holidayPay)
      .plus(line.nightDiffPay)
      .plus(line.overtimePay)
      .plus(line.allowances)
      .plus(line.extraEarnings ?? 0)
    expect(line.grossPay).toBe(expected.toFixed(2))
    expect(Number(line.holidayPay)).toBeGreaterThan(0)
  })
})
