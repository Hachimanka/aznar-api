import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import bcrypt from 'bcryptjs'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { attendance, employees, payrollLines, users } from '../src/db/schema.js'
import { seedDatabase } from '../src/seed/seed.js'
import { addDays, manilaDate, manilaInstant } from '../src/lib/dates.js'
import { resetRoleCache } from '../src/services/roles.js'
import { assignPunches, distanceMetres, erasableFrom, tagLocation } from '../src/services/platform.js'
import { builtinAnswer } from '../src/services/inquiry.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
let emps: { id: string; employeeNo: string; email: string; hireDate: string }[]
const as = (token: string, method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body)
const login = async (email: string, appName: 'apay' | 'azone' = 'apay') => request(app).post('/auth/login').send({ email, password: PASSWORD, app: appName })

beforeAll(async () => {
  resetRoleCache()
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await login('hr@aznar.com')).body.token
  emps = (await as(hr, 'get', '/apay/employees')).body.filter((e: { status: string }) => e.status === 'active')
})
afterAll(async () => {
  resetRoleCache()
  await disconnectDb()
})

describe('pure helpers', () => {
  it('computes retention, distance, geofence and punch order', () => {
    expect(erasableFrom('2020-02-29', 5)).toBe('2025-03-01')
    expect(erasableFrom('2021-06-30', 5)).toBe('2026-06-30')
    const cebu = { lat: 10.2935, lng: 123.9022 }
    expect(distanceMetres(cebu, { lat: 10.3035, lng: 123.9022 })).toBeGreaterThan(1000)
    const site = { name: 'Pier 1', ...cebu, radius: 150 }
    expect(tagLocation({ ...cebu, accuracy: 10 }, [site])).toMatchObject({ site: 'Pier 1', outside: false, distance: 0 })
    expect(tagLocation({ lat: 10.3035, lng: 123.9022, accuracy: 10 }, [site]).outside).toBe(true)

    const at = (h: number, m = 0) => manilaInstant('2026-11-02', h, m)
    expect(assignPunches([{ at: at(8) }])).toMatchObject({ timeIn: at(8), timeOut: null })
    const four = assignPunches([{ at: at(17) }, { at: at(8) }, { at: at(12) }, { at: at(13) }, { at: at(17, 0) }])
    expect(four).toEqual({ timeIn: at(8), breakOut: at(12), breakIn: at(13), timeOut: at(17) })
    // Three punches: break is incomplete, so only in/out
    expect(assignPunches([{ at: at(8) }, { at: at(12) }, { at: at(17) }])).toMatchObject({ timeIn: at(8), breakOut: null, timeOut: at(17) })
    expect(assignPunches([{ at: at(9), kind: 'timeIn' }])).toMatchObject({ timeIn: at(9) })
  })
})

describe('access rights (#85)', () => {
  let financeId: string
  it('keeps other roles out until HR grants permissions, then follows the matrix', async () => {
    const created = await as(hr, 'post', '/apay/access/accounts', { name: 'Fiona Finance', email: 'fiona@aznar.com', role: 'finance', title: 'Finance Officer' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    expect(created.body.temporaryPassword).toHaveLength(12)
    financeId = created.body.account.id
    await db().update(users).set({ passwordHash: await bcrypt.hash(PASSWORD, 4), mustChangePassword: false }).where(eq(users.id, financeId))

    expect((await login('fiona@aznar.com')).status).toBe(403)

    // A module permission alone isn't enough: the role also needs a company to open
    expect((await as(hr, 'put', '/apay/access/roles', { payroll_admin: [], finance: ['reports.view'], management: [] })).status).toBe(200)
    expect((await login('fiona@aznar.com')).status).toBe(403)

    const grant = await as(hr, 'put', '/apay/access/roles', { payroll_admin: [], finance: ['reports.view', 'company.asc'], management: [] })
    expect(grant.status).toBe(200)
    const ok = await login('fiona@aznar.com')
    expect(ok.status).toBe(200)
    expect(ok.body.user.permissions).toEqual(['reports.view', 'company.asc'])
    const fin = ok.body.token
    const me = (await as(fin, 'get', '/apay/me')).body
    expect(me.permissions).toEqual(['reports.view', 'company.asc'])
    expect(me.companies).toEqual(['ASC'])
    expect((await as(fin, 'get', '/apay/companies')).body.map((c: { code: string }) => c.code)).toEqual(['ASC'])
    // Only the granted company opens
    expect((await as(fin, 'get', '/apay/periods').set('X-Company', 'EBASCO')).status).toBe(403)
    // Can read, can't write or open settings
    expect((await as(fin, 'get', '/apay/periods')).status).toBe(200)
    expect((await as(fin, 'post', '/apay/applicants', { firstName: 'A', lastName: 'B', position: 'Deckhand' })).status).toBe(403)
    expect((await as(fin, 'get', '/apay/audit')).status).toBe(403)
    expect((await as(fin, 'put', '/apay/access/roles', { payroll_admin: [], finance: ['settings.manage'], management: [] })).status).toBe(403)

    // Revoking takes effect on the next request
    await as(hr, 'put', '/apay/access/roles', { payroll_admin: [], finance: [], management: [] })
    expect((await as(fin, 'get', '/apay/periods')).status).toBe(403)
  })

  it('promotes an existing AZONE account without a new password, and protects the last HR', async () => {
    const e = emps[0]
    const promoted = await as(hr, 'post', '/apay/access/accounts', { name: 'Promoted', email: e.email, role: 'management' })
    expect(promoted.status).toBe(200)
    expect(promoted.body.temporaryPassword).toBeNull()
    const demote = await as(hr, 'put', `/apay/access/accounts/${promoted.body.account.id}`, { role: 'employee' })
    expect(demote.body.role).toBe('employee')

    const list = (await as(hr, 'get', '/apay/access')).body
    const me = list.accounts.find((a: { email: string }) => a.email === 'hr@aznar.com')
    expect((await as(hr, 'put', `/apay/access/accounts/${me.id}`, { active: false })).status).toBe(400)
    expect((await as(hr, 'put', `/apay/access/accounts/${financeId}`, { active: false })).body.active).toBe(false)
  })
})

describe('applicant tracking (#50, #51)', () => {
  it('moves an applicant through the pipeline, tracks documents and hires them into a 201 file', async () => {
    const a = await as(hr, 'post', '/apay/applicants', {
      firstName: 'Paolo',
      lastName: 'Reyes',
      email: 'paolo@example.com',
      position: 'Able Seaman',
      source: 'Walk-in',
      documents: { nbi: { received: true, date: manilaDate() }, medical: { received: false } },
    })
    expect(a.status, JSON.stringify(a.body)).toBe(201)
    expect(a.body).toMatchObject({ stage: 'applied', documentsReceived: 1 })
    expect((await as(hr, 'post', `/apay/applicants/${a.body.id}/stage`, { stage: 'offer' })).status).toBe(409)
    for (const stage of ['screening', 'interview', 'offer']) expect((await as(hr, 'post', `/apay/applicants/${a.body.id}/stage`, { stage })).status).toBe(200)
    expect((await as(hr, 'post', `/apay/applicants/${a.body.id}/stage`, { stage: 'hired' })).status).toBe(400)

    const hire = await as(hr, 'post', '/apay/employees', {
      applicantId: a.body.id,
      employeeNo: 'AZ-ATS-01',
      firstName: 'Paolo',
      lastName: 'Reyes',
      email: 'paolo.reyes@aznar.com',
      position: 'Able Seaman',
      department: 'Operations',
      employmentType: 'Probationary',
      status: 'active',
      monthlyBasic: '18000',
      hireDate: manilaDate(),
      taxStatus: 'S',
    })
    expect(hire.status, JSON.stringify(hire.body)).toBe(201)
    const linked = (await as(hr, 'get', `/apay/applicants?employeeId=${hire.body.employee.id}`)).body
    expect(linked[0]).toMatchObject({ stage: 'hired', employeeId: hire.body.employee.id })
    expect((await as(hr, 'delete', `/apay/applicants/${a.body.id}`)).status).toBe(409)
  })
})

describe('biometric devices (#84)', () => {
  it('accepts punches only with a valid device key and fills the day in order', async () => {
    const reg = await as(hr, 'post', '/apay/devices', { name: 'Main gate', location: 'Pier 1' })
    expect(reg.status).toBe(201)
    const key: string = reg.body.key
    expect(key.startsWith('azb_')).toBe(true)
    expect((await as(hr, 'get', '/apay/devices')).body[0]).not.toHaveProperty('keyHash')

    const push = (k: string, body: object) => request(app).post('/integrations/biometrics/punches').set('Authorization', `Bearer ${k}`).send(body)
    expect((await push('azb_wrong', { punches: [] })).status).toBe(401)

    const e = emps[1]
    const day = addDays(manilaDate(), -1)
    const iso = (h: number, m = 0) => manilaInstant(day, h, m).toISOString()
    await db().delete(attendance).where(and(eq(attendance.employeeId, e.id), eq(attendance.date, day)))
    const res = await push(key, {
      punches: [
        { employeeNo: e.employeeNo, at: iso(8, 2) },
        { employeeNo: e.employeeNo, at: iso(12) },
        { employeeNo: 'NOPE-1', at: iso(8) },
      ],
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ received: 3, saved: 2, skipped: 1 })
    // Later batch completes the day
    await push(key, { punches: [{ employeeNo: e.employeeNo, at: iso(13) }, { employeeNo: e.employeeNo, at: iso(17, 5) }] })
    const [row] = await db()
      .select()
      .from(attendance)
      .where(and(eq(attendance.employeeId, e.id), eq(attendance.date, day)))
    expect(row.source).toBe('biometric')
    expect(row.timeIn?.toISOString()).toBe(iso(8, 2))
    expect(row.breakOut?.toISOString()).toBe(iso(12))
    expect(row.breakIn?.toISOString()).toBe(iso(13))
    expect(row.timeOut?.toISOString()).toBe(iso(17, 5))

    // A rotated key replaces the old one
    const rotated = await as(hr, 'post', `/apay/devices/${reg.body.device.id}/rotate`)
    expect((await push(key, { punches: [{ employeeNo: e.employeeNo, at: iso(17, 6) }] })).status).toBe(401)
    expect((await push(rotated.body.key, { punches: [{ employeeNo: e.employeeNo, at: iso(17, 6) }] })).status).toBe(200)
  })
})

describe('geo-tagged AZONE punches (#88)', () => {
  it('records the location and enforces sites when HR turns it on', async () => {
    const e = emps[2]
    const [u] = await db().select().from(users).where(eq(users.employeeId, e.id))
    await db().update(users).set({ passwordHash: await bcrypt.hash(PASSWORD, 4), mustChangePassword: false }).where(eq(users.id, u.id))
    await db().delete(attendance).where(and(eq(attendance.employeeId, e.id), eq(attendance.date, manilaDate())))
    const emp = (await login(u.email, 'azone')).body.token

    const pier = { lat: 10.2935, lng: 123.9022 }
    expect((await as(hr, 'put', '/apay/geofence', { mode: 'enforce', sites: [{ name: 'Pier 1', ...pier, radius: 200 }] })).status).toBe(200)
    expect((await as(emp, 'post', '/azone/attendance/punch', { kind: 'timeIn' })).status).toBe(400)
    const far = await as(emp, 'post', '/azone/attendance/punch', { kind: 'timeIn', geo: { lat: 10.35, lng: 123.9022, accuracy: 15 } })
    expect(far.status).toBe(403)
    const ok = await as(emp, 'post', '/azone/attendance/punch', { kind: 'timeIn', geo: { ...pier, accuracy: 15 } })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.geo).toMatchObject({ site: 'Pier 1', outside: false })

    const daily = (await as(hr, 'get', `/apay/attendance/daily?date=${manilaDate()}`)).body
    expect(daily.rows.find((r: { employeeId: string }) => r.employeeId === e.id).geo.timeIn).toMatchObject({ site: 'Pier 1' })
    await as(hr, 'put', '/apay/geofence', { mode: 'record', sites: [] })
  })
})

describe('data privacy (#86)', () => {
  it('records consent, exports personal data, and erases only after retention', async () => {
    const e = emps[3]
    const [u] = await db().select().from(users).where(eq(users.employeeId, e.id))
    await db().update(users).set({ passwordHash: await bcrypt.hash(PASSWORD, 4), mustChangePassword: false }).where(eq(users.id, u.id))
    const emp = (await login(u.email, 'azone')).body.token

    const notice = (await as(emp, 'get', '/azone/privacy')).body
    expect(notice.current).toBe(false)
    expect((await as(emp, 'post', '/azone/privacy/consent', { version: 'old' })).status).toBe(409)
    expect((await as(emp, 'post', '/azone/privacy/consent', { version: notice.version })).body.current).toBe(true)
    expect((await as(hr, 'get', '/apay/privacy')).body.consent.consented).toBeGreaterThanOrEqual(1)

    const exp = await as(hr, 'get', `/apay/employees/${e.id}/privacy-export`)
    expect(exp.status).toBe(200)
    expect(exp.body.subject.employeeNo).toBe(e.employeeNo)
    expect(JSON.stringify(exp.body)).not.toContain('passwordHash')

    // The employee can download their own copy from AZONE (right of access)
    const own = await as(emp, 'get', '/azone/privacy/export')
    expect(own.status).toBe(200)
    expect(own.body.subject.employeeNo).toBe(e.employeeNo)
    expect(JSON.stringify(own.body)).not.toContain('passwordHash')

    // Separated 2 years ago: still within the 5-year retention
    await db().update(employees).set({ status: 'resigned', separationDate: addDays(manilaDate(), -730) }).where(eq(employees.id, e.id))
    expect((await as(hr, 'post', `/apay/employees/${e.id}/anonymize`, { confirm: e.employeeNo })).status).toBe(409)
    await db().update(employees).set({ separationDate: addDays(manilaDate(), -6 * 366) }).where(eq(employees.id, e.id))
    expect((await as(hr, 'get', '/apay/privacy')).body.dueForErasure.map((d: { employeeId: string }) => d.employeeId)).toContain(e.id)
    expect((await as(hr, 'post', `/apay/employees/${e.id}/anonymize`, { confirm: 'wrong' })).status).toBe(400)
    const done = await as(hr, 'post', `/apay/employees/${e.id}/anonymize`, { confirm: e.employeeNo })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    const [after] = await db().select().from(employees).where(eq(employees.id, e.id))
    expect(after).toMatchObject({ firstName: 'Former employee', email: '', sss: '', tin: '' })
    expect(await db().select().from(users).where(eq(users.employeeId, e.id))).toHaveLength(0)
    const lines = await db().select().from(payrollLines).where(eq(payrollLines.employeeId, e.id))
    expect(lines.every((l) => l.name.startsWith('Former employee'))).toBe(true)
  })
})

describe('backup (#83)', () => {
  it('exports every table without secrets', async () => {
    const res = await as(hr, 'get', '/apay/backup')
    expect(res.status).toBe(200)
    expect(res.body.counts.employees).toBeGreaterThan(0)
    expect(res.body.tables.users[0]).not.toHaveProperty('passwordHash')
    expect(res.body.tables).not.toHaveProperty('password_reset_tokens')
    expect((await as(hr, 'get', '/apay/backup/status')).body.lastExportAt).toBe(res.body.createdAt)
  })
})

describe('AI inquiry (#81)', () => {
  it('answers from the employee’s own data with the built-in helper when no API key is set', async () => {
    const e = emps[4]
    const [u] = await db().select().from(users).where(eq(users.employeeId, e.id))
    await db().update(users).set({ passwordHash: await bcrypt.hash(PASSWORD, 4), mustChangePassword: false }).where(eq(users.id, u.id))
    const emp = (await login(u.email, 'azone')).body.token
    expect((await as(emp, 'get', '/azone/inquiry')).body.ai).toBe(false)
    const res = await as(emp, 'post', '/azone/inquiry', { question: 'How many vacation leave credits do I have?' })
    expect(res.status).toBe(200)
    expect(res.body.source).toBe('builtin')
    expect(res.body.answer).toContain('Vacation Leave')

    const ctx = { today: '', employee: null, leaveBalances: [], payslips: [], loans: [], last3WeeksAttendance: [], pendingRequests: [], upcomingHolidays: [] }
    expect(builtinAnswer('what is my loan balance', ctx)).toBe('You have no active loans on record.')
  })
})
