import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { employees } from '../src/db/schema.js'
import { seedDatabase } from '../src/seed/seed.js'
import { resetRoleCache } from '../src/services/roles.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
type Emp = { id: string; firstName: string; lastName: string; status: string }
let asc: Emp[]
let headcount = 0
const call = (company: string | null, method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
  const r = request(app)[method](path).set('Authorization', `Bearer ${hr}`)
  return (company ? r.set('X-Company', company) : r.set('X-Company', '')).send(body)
}

beforeAll(async () => {
  resetRoleCache()
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await request(app).post('/auth/login').send({ email: 'hr@aznar.com', password: PASSWORD, app: 'apay' })).body.token
  const all: Emp[] = (await call('ASC', 'get', '/apay/employees')).body
  asc = all.filter((e) => e.status === 'active')
  headcount = all.filter((e) => e.status !== 'resigned').length
})
afterAll(async () => {
  resetRoleCache()
  await disconnectDb()
})

describe('companies', () => {
  it('needs a company for APAY data, but not for who-am-I and the picker', async () => {
    expect((await call(null, 'get', '/apay/employees')).status).toBe(428)
    expect((await call('NOPE', 'get', '/apay/employees')).status).toBe(400)
    const me = await call(null, 'get', '/apay/me')
    expect(me.body.companies).toEqual(['ASC', 'EBASCO', 'TSTI'])
    const list = (await call(null, 'get', '/apay/companies')).body
    expect(list.map((c: { code: string }) => c.code)).toEqual(['ASC', 'EBASCO', 'TSTI'])
    expect(list[0].employees).toBe(headcount)
    expect(list[1]).toMatchObject({ name: 'E.B. Aznar Shipping Corporation', employees: 0 })
  })

  it('keeps every company’s data apart and transfers an employee with their history', async () => {
    expect(asc.length).toBeGreaterThan(2)
    expect((await call('EBASCO', 'get', '/apay/employees')).body).toEqual([])
    const leo = asc[0]
    // Another company can't open them, by id or through a filing
    expect((await call('EBASCO', 'get', `/apay/employees/${leo.id}`)).status).toBe(404)
    expect((await call('EBASCO', 'get', `/apay/employees/${leo.id}/records`)).status).toBe(404)
    expect((await call('EBASCO', 'post', '/apay/adjustments', { employeeId: leo.id, kind: 'allowance', category: 'taxable', name: 'Rice', amount: '500.00' })).status).toBe(404)

    // Each company has its own payroll periods
    const ascPeriods = (await call('ASC', 'get', '/apay/periods')).body
    const ebPeriods = (await call('EBASCO', 'get', '/apay/periods')).body
    expect(ebPeriods.length).toBe(1)
    expect(ascPeriods.some((p: { id: string }) => p.id === ebPeriods[0].id)).toBe(false)
    expect((await call('ASC', 'get', `/apay/periods/${ebPeriods[0].id}`)).status).toBe(404)
    // An empty company computes an empty payroll; ASC's people never show up in it
    const computed = await call('EBASCO', 'post', `/apay/periods/${ebPeriods[0].id}/compute`)
    expect(computed.status).toBe(200)
    expect(computed.body.headcount).toBe(0)

    // Transfer ASC → EBASCO
    const moved = await call('ASC', 'post', `/apay/employees/${leo.id}/transfer`, { company: 'EBASCO', remarks: 'Moved to the EBASCO office' })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    const [row] = await db().select({ company: employees.company }).from(employees).where(eq(employees.id, leo.id))
    expect(row.company).toBe('EBASCO')
    expect((await call('ASC', 'get', `/apay/employees/${leo.id}`)).status).toBe(404)
    const records = (await call('EBASCO', 'get', `/apay/employees/${leo.id}/records`)).body
    expect(records.some((r: { data: { type: string } }) => r.data.type === 'transfer')).toBe(true)
    const again = await call('EBASCO', 'post', `/apay/periods/${ebPeriods[0].id}/compute`)
    expect(again.body.headcount).toBe(1)
    expect((await call('EBASCO', 'post', `/apay/employees/${leo.id}/transfer`, { company: 'EBASCO' })).status).toBe(400)
  })

  it('keeps announcements to the company unless posted to every company', async () => {
    const own = await call('TSTI', 'post', '/apay/announcements', { category: 'HR', title: 'TSTI only notice', body: 'Only for Tabuelan Sea Transport.', status: 'published', audience: 'all' })
    expect(own.status, JSON.stringify(own.body)).toBe(201)
    const all = await call('TSTI', 'post', '/apay/announcements', { category: 'HR', title: 'Notice for everyone', body: 'For all three companies.', status: 'published', audience: 'all', allCompanies: true })
    expect(all.status).toBe(201)
    const seenByAsc = (await call('ASC', 'get', '/apay/announcements')).body.map((a: { title: string }) => a.title)
    expect(seenByAsc).toContain('Notice for everyone')
    expect(seenByAsc).not.toContain('TSTI only notice')
    // The audit trail is per company too
    const ascAudit = (await call('ASC', 'get', '/apay/audit')).body.map((a: { target: string }) => a.target)
    expect(ascAudit).not.toContain('TSTI only notice')
    expect((await call('TSTI', 'get', '/apay/audit')).body.map((a: { target: string }) => a.target)).toContain('TSTI only notice')
    expect((await call('ASC', 'put', `/apay/announcements/${own.body.id}`, { category: 'HR', title: 'Hijack', body: 'Changed by another company.', status: 'published', audience: 'all' })).status).toBe(404)
  })

  it('keeps a company profile per company', async () => {
    const saved = await call('TSTI', 'put', '/apay/company-profile', { name: 'Tabuelan Sea Transport, Inc.', sss: '03-1234567-8' })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ code: 'TSTI', sss: '03-1234567-8' })
    expect((await call('ASC', 'get', '/apay/company-profile')).body).toMatchObject({ code: 'ASC', name: 'Aznar Shipping Corp.', sss: '' })
  })
})
