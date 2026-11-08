import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { connectMemoryDb, disconnectDb } from '../src/db/index.js'
import { seedDatabase } from '../src/seed/seed.js'
import { manilaDate, addDays } from '../src/lib/dates.js'
import { sssEc, tenureYears, yearsBetween } from '../src/services/reports.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
const get = (path: string) => request(app).get(path).set('Authorization', `Bearer ${hr}`)

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await request(app).post('/auth/login').send({ email: 'hr@aznar.com', password: PASSWORD, app: 'apay' })).body.token
})
afterAll(async () => {
  await disconnectDb()
})

describe('report helpers', () => {
  it('counts whole years and SSS EC', () => {
    expect(yearsBetween('1990-06-15', '2026-06-14')).toBe(35)
    expect(yearsBetween('1990-06-15', '2026-06-15')).toBe(36)
    expect(tenureYears('2020-01-01', '2026-01-01')).toBe(6)
    expect(sssEc('14500')).toBe('10.00')
    expect(sssEc('15000')).toBe('30.00')
  })
})

describe('reports API', () => {
  it('lists the catalog', async () => {
    const list = (await get('/apay/reports')).body
    expect(list.map((r: { key: string }) => r.key)).toEqual(
      expect.arrayContaining(['demographics', 'org-chart', 'attrition', 'bir-2316', 'sss-remittance', 'cost-center', 'overtime-cost', 'tardiness']),
    )
  })

  it('runs every report with the same shape', async () => {
    const today = manilaDate()
    const query = `year=${today.slice(0, 4)}&month=${today.slice(0, 7)}&from=${addDays(today, -90)}&to=${today}`
    const list = (await get('/apay/reports')).body as { key: string }[]
    for (const { key } of list) {
      const res = await get(`/apay/reports/${key}?${query}`)
      expect(res.status, `${key}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(200)
      expect(res.body.key).toBe(key)
      expect(res.body.columns.length).toBeGreaterThan(0)
      expect(Array.isArray(res.body.rows)).toBe(true)
      for (const row of res.body.rows.slice(0, 3)) for (const c of res.body.columns) expect(row, `${key}.${c.key}`).toHaveProperty(c.key)
    }
  })

  it('demographics shares add up to 100% per grouping', async () => {
    const r = (await get('/apay/reports/demographics')).body
    const dept = r.rows.filter((x: { dimension: string }) => x.dimension === 'Department')
    expect(Math.round(dept.reduce((s: number, x: { percent: number }) => s + x.percent, 0))).toBe(100)
  })

  it('cost center totals match the sum of departments', async () => {
    const today = manilaDate()
    const r = (await get(`/apay/reports/cost-center?from=${addDays(today, -120)}&to=${today}`)).body
    expect(r.rows.length).toBeGreaterThan(0)
    const total = r.rows.reduce((s: number, x: { cost: string }) => s + Number(x.cost), 0)
    expect(Number(r.totals.cost)).toBeCloseTo(total, 2)
  })

  it('SSS remittance includes EC and total = EE + ER + EC', async () => {
    // A month with released payroll in the seed: the month of the latest released cut-off
    const periods = (await get('/apay/periods')).body as { end: string; status: string }[]
    const released = periods.find((p) => p.status === 'released')!
    const r = (await get(`/apay/reports/sss-remittance?month=${released.end.slice(0, 7)}`)).body
    expect(r.rows.length).toBeGreaterThan(0)
    for (const x of r.rows) expect(Number(x.total)).toBeCloseTo(Number(x.ee) + Number(x.er) + Number(x.ec), 2)
  })

  it('validates parameters and unknown reports', async () => {
    expect((await get('/apay/reports/absences?from=2026-05-01&to=2026-04-01')).status).toBe(400)
    expect((await get('/apay/reports/nope')).status).toBe(404)
    expect((await get('/apay/reports/sss-remittance?month=2026-13')).status).toBe(400)
  })
})
