import request from 'supertest'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { connectMemoryDb } from '../src/db/index.js'
import { resetCompaniesCache } from '../src/services/companies.js'
import { resetRoleCache } from '../src/services/roles.js'
import { seedDatabase } from '../src/seed/seed.js'

const PASSWORD = 'TestPassword@2026'
const app = createApp()

async function login(email: string) {
  const res = await request(app).post('/auth/login').send({ email, password: PASSWORD, app: 'apay' })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

describe('Dynamic companies', () => {
  let hrToken: string

  beforeAll(async () => {
    resetCompaniesCache()
    resetRoleCache()
    await connectMemoryDb()
    await seedDatabase({ password: PASSWORD })
    hrToken = (await login('hr@aznar.com')).token
  })

  it('starts with the 3 default companies and lets HR add, open, grant access, transfer to, and update a 4th company', async () => {
    const initial = await request(app).get('/apay/companies').set('Authorization', `Bearer ${hrToken}`)
    expect(initial.status).toBe(200)
    expect(initial.body.map((c: { code: string }) => c.code)).toEqual(['ASC', 'EBASCO', 'TSTI'])

    // Add a 4th company without needing X-Company header (works right from the company picker)
    const created = await request(app)
      .post('/apay/companies')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ code: 'ncl', name: 'New Cebu Logistics, Inc.', short: 'New Cebu Logistics', theme: 'violet' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    expect(created.body).toMatchObject({ code: 'NCL', name: 'New Cebu Logistics, Inc.', short: 'New Cebu Logistics', theme: 'violet', active: true, employees: 0 })

    // Duplicate code is rejected
    const dup = await request(app)
      .post('/apay/companies')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ code: 'NCL', name: 'Duplicate Corp' })
    expect(dup.status).toBe(409)

    // HR can immediately open the new company
    const nclEmployees = await request(app).get('/apay/employees').set('Authorization', `Bearer ${hrToken}`).set('X-Company', 'NCL')
    expect(nclEmployees.status).toBe(200)
    expect(nclEmployees.body).toEqual([])

    const nclProfile = await request(app).get('/apay/company-profile').set('Authorization', `Bearer ${hrToken}`).set('X-Company', 'NCL')
    expect(nclProfile.status).toBe(200)
    expect(nclProfile.body.name).toBe('New Cebu Logistics, Inc.')

    // Access rights automatically include company.ncl
    const access = await request(app).get('/apay/access').set('Authorization', `Bearer ${hrToken}`).set('X-Company', 'NCL')
    expect(access.status).toBe(200)
    expect(access.body.permissions).toContain('company.ncl')
    expect(access.body.permissionLabels['company.ncl']).toContain('NCL')

    // Grant company.ncl + employees.manage to payroll_admin
    const grant = await request(app)
      .put('/apay/access/roles')
      .set('Authorization', `Bearer ${hrToken}`)
      .set('X-Company', 'NCL')
      .send({ payroll_admin: ['employees.manage', 'company.ncl'], finance: [], management: [] })
    expect(grant.status, JSON.stringify(grant.body)).toBe(200)
    expect(grant.body.matrix.payroll_admin).toContain('company.ncl')

    // Transfer an ASC employee into NCL
    const ascList = await request(app).get('/apay/employees').set('Authorization', `Bearer ${hrToken}`).set('X-Company', 'ASC')
    const emp = ascList.body.find((e: { status: string }) => e.status === 'active')
    const transfer = await request(app)
      .post(`/apay/employees/${emp.id}/transfer`)
      .set('Authorization', `Bearer ${hrToken}`)
      .set('X-Company', 'ASC')
      .send({ company: 'NCL', remarks: 'Opening NCL office' })
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(200)
    expect(transfer.body.company).toBe('NCL')

    // Cannot archive NCL while it still has an active employee
    const archiveBlocked = await request(app)
      .put('/apay/companies/NCL')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ active: false })
    expect(archiveBlocked.status).toBe(409)

    // Update NCL metadata (name & theme)
    const updated = await request(app)
      .put('/apay/companies/NCL')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ name: 'New Cebu Logistics Corp.', theme: 'teal' })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ code: 'NCL', name: 'New Cebu Logistics Corp.', theme: 'teal', employees: 1 })
  })
})
