import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import bcrypt from 'bcryptjs'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { users } from '../src/db/schema.js'
import { eq } from 'drizzle-orm'
import { signToken } from '../src/middleware/auth.js'
import { seedDatabase } from '../src/seed/seed.js'
import { sum } from '../src/lib/payroll.js'
import { addDays, manilaDate } from '../src/lib/dates.js'

const PASSWORD = 'Test@12345'
const app = createApp()

async function login(email: string, appName: 'azone' | 'apay') {
  const res = await request(app).post('/auth/login').send({ email, password: PASSWORD, app: appName })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.token as string
}

beforeAll(async () => {
  // Real Postgres (PGlite) with the same migrations Supabase gets
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
})

afterAll(async () => {
  await disconnectDb()
})

describe('auth', () => {
  it('rejects a wrong password with a generic message', async () => {
    const res = await request(app).post('/auth/login').send({ email: 'payroll@aznar.com', password: 'nope', app: 'apay' })
    expect(res.status).toBe(401)
    expect(res.body.message).toBe('Incorrect email or password')
  })

  it('does not let employees into APAY', async () => {
    const res = await request(app).post('/auth/login').send({ email: 'leonard.forrosuelo@aznar.com', password: PASSWORD, app: 'apay' })
    expect(res.status).toBe(403)
  })

  it('ignores the role the client asks for', async () => {
    const res = await request(app).post('/auth/login').send({ email: 'hr@aznar.com', password: PASSWORD, app: 'apay', role: 'payroll_admin' })
    expect(res.body.user.role).toBe('hr')
  })

  it('does not accept an AZONE token on APAY routes', async () => {
    const token = await login('leonard.forrosuelo@aznar.com', 'azone')
    const res = await request(app).get('/apay/employees').set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(401)
  })

  it('requires a token', async () => {
    expect((await request(app).get('/azone/me')).status).toBe(401)
  })
})

describe('AZONE', () => {
  let token: string
  beforeAll(async () => {
    token = await login('leonard.forrosuelo@aznar.com', 'azone')
  })
  const get = (path: string) => request(app).get(path).set('Authorization', `Bearer ${token}`)

  it('returns the profile without salary and with masked government IDs', async () => {
    const res = await get('/azone/me')
    expect(res.body.fullName).toBe('Leonard Forrosuelo')
    expect(res.body.monthlyBasic).toBeUndefined()
    expect(res.body.govIds.sss).toContain('•')
  })

  it('lists released payslips whose net equals gross minus deductions', async () => {
    const res = await get('/azone/payslips')
    expect(res.body).toHaveLength(6)
    for (const p of res.body) expect(sum([p.net, p.totalDeductions])).toBe(p.gross)
  })

  it('cannot read another employee’s payslip', async () => {
    const other = await login('maria.santos@aznar.com', 'azone')
    const mine = (await get('/azone/payslips')).body[0].id
    const res = await request(app).get(`/azone/payslips/${mine}`).set('Authorization', `Bearer ${other}`)
    expect(res.status).toBe(404)
  })

  it('validates leave filing', async () => {
    const res = await request(app)
      .post('/azone/leaves')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'vacation', startDate: '2026-12-10', endDate: '2026-12-01', reason: 'Trip' })
    expect(res.status).toBe(400)
  })

  it('returns leave balances and only published announcements', async () => {
    expect((await get('/azone/leaves/balances')).body.map((b: { type: string }) => b.type)).toEqual(['vacation', 'sick', 'emergency', 'birthday'])
    expect((await get('/azone/announcements')).body.every((a: { title: string }) => a.title !== '13th Month Pay Schedule')).toBe(true)
  })

  it('returns a DTR month and a today record', async () => {
    const today = (await get('/azone/attendance/today')).body
    expect(today.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const month = (await get(`/azone/attendance?month=${today.date.slice(0, 7)}`)).body
    expect(month.at(-1).date).toBe(today.date)
  })
})

describe('APAY payroll cycle', () => {
  let hr: string
  beforeAll(async () => {
    hr = await login('hr@aznar.com', 'apay')
  })
  const as = (token: string) => ({
    get: (path: string) => request(app).get(path).set('Authorization', `Bearer ${token}`),
    post: (path: string, body?: object) =>
      request(app)
        .post(path)
        .set('Authorization', `Bearer ${token}`)
        .send(body ?? {}),
  })

  it('is HR-only by default: other staff accounts can’t sign in, and their old tokens are refused', async () => {
    const passwordHash = await bcrypt.hash(PASSWORD, 4)
    for (const role of ['payroll_admin', 'finance', 'management'] as const) {
      const [u] = await db().insert(users).values({ email: `${role}@aznar.com`, passwordHash, name: role, role }).returning()
      const res = await request(app).post('/auth/login').send({ email: u.email, password: PASSWORD, app: 'apay' })
      expect(res.status).toBe(403)
      expect(res.body.message).toBe('Your account has no access to APAY. Ask HR to grant it.')
      const oldToken = signToken({ userId: u.id, name: u.name, role, app: 'apay' })
      expect((await as(oldToken).get('/apay/periods')).status).toBe(403)
    }
  })

  it('lets HR edit/upload cut-off attendance that payroll then uses', async () => {
    const open = (await as(hr).get('/apay/periods')).body.find((p: { status: string }) => p.status === 'draft')
    const put = (body: object) => request(app).put(`/apay/periods/${open.id}/attendance`).set('Authorization', `Bearer ${hr}`).send(body)
    const rows = (await as(hr).get(`/apay/periods/${open.id}/attendance`)).body
    const leo = rows.find((r: { name: string }) => r.name === 'Leonard Forrosuelo')
    expect(leo.source).toBe('dtr')
    // Days of the cut-off still ahead are counted present, and reported separately
    expect(leo.upcomingDays).toEqual(expect.any(Number))
    expect(leo.upcomingDays).toBeLessThanOrEqual(leo.daysPresent)
    const edit = {
      employeeId: leo.employeeId,
      daysPresent: leo.workingDays - 2,
      absentDays: 2,
      lateMinutes: 30,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
    }

    // Day counts must add up to the working days
    expect((await put({ source: 'manual', rows: [{ ...edit, absentDays: 3 }] })).status).toBe(400)

    // Editing a computed payroll sends it back to draft so stale numbers can't be approved
    await as(hr).post(`/apay/periods/${open.id}/compute`)
    const saved = await put({ source: 'manual', rows: [edit] })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    expect(saved.body.find((r: { employeeId: string }) => r.employeeId === leo.employeeId)).toMatchObject({ absentDays: 2, lateMinutes: 30, source: 'manual', upcomingDays: 0 })
    expect((await as(hr).get(`/apay/periods/${open.id}`)).body.status).toBe('draft')
    expect((await as(hr).get(`/apay/periods/${open.id}/lines`)).body).toHaveLength(0)

    await as(hr).post(`/apay/periods/${open.id}/compute`)
    const line = (await as(hr).get(`/apay/periods/${open.id}/lines`)).body.find((l: { employeeId: string }) => l.employeeId === leo.employeeId)
    expect(line.absencesDeduction).toBe('4597.70') // 2 days × (50,000 × 12 ÷ 261)

    // Reset goes back to the DTR numbers
    const reset = await request(app).delete(`/apay/periods/${open.id}/attendance/${leo.employeeId}`).set('Authorization', `Bearer ${hr}`)
    expect(reset.status).toBe(200)
    expect(reset.body.find((r: { employeeId: string }) => r.employeeId === leo.employeeId)).toMatchObject({ absentDays: leo.absentDays, source: 'dtr', upcomingDays: leo.upcomingDays })
  })

  it('lets HR enter, correct and clear daily time records', async () => {
    await as(hr).get('/apay/periods') // makes sure today's cut-off exists
    const today = manilaDate()
    const put = (body: object) => request(app).put('/apay/attendance/daily').set('Authorization', `Bearer ${hr}`).send(body)
    const day = (await as(hr).get(`/apay/attendance/daily?date=${today}`)).body
    expect(day.period.status).toBe('draft')
    expect(day.shift).toEqual({ timeIn: '08:00', breakOut: '12:00', breakIn: '13:00', timeOut: '17:00' })
    const [a, b] = day.rows
    const offDay = day.holiday || [0, 6].includes(new Date(`${today}T00:00:00Z`).getUTCDay())
    const rec = (employeeId: string, t: [string | null, string | null, string | null, string | null]) => ({
      employeeId,
      date: today,
      timeIn: t[0],
      breakOut: t[1],
      breakIn: t[2],
      timeOut: t[3],
    })

    // A regular day (30 min late) and a night shift that ends after midnight
    const saved = await put({ source: 'manual', rows: [rec(a.employeeId, ['08:30', '12:00', '13:00', '17:30']), rec(b.employeeId, ['22:00', null, null, '06:00'])] })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    expect(saved.body).toMatchObject({ saved: 2, cleared: 0, dates: [today] })
    const after = (await as(hr).get(`/apay/attendance/daily?date=${today}`)).body.rows
    expect(after.find((r: { employeeId: string }) => r.employeeId === a.employeeId)).toMatchObject({
      timeIn: '08:30',
      timeOut: '17:30',
      // Lates only count on workdays (the test may run on a weekend or holiday)
      status: offDay ? 'present' : 'late',
      lateMinutes: offDay ? 0 : 30,
      hoursWorked: 8,
      source: 'manual',
    })
    expect(after.find((r: { employeeId: string }) => r.employeeId === b.employeeId)).toMatchObject({ timeIn: '22:00', timeOut: '06:00', hoursWorked: 7 })

    // Validation: half a break, out-of-order times, future days
    expect((await put({ source: 'manual', rows: [rec(a.employeeId, ['08:00', '12:00', null, '17:00'])] })).status).toBe(400)
    expect((await put({ source: 'manual', rows: [rec(a.employeeId, ['08:00', '07:00', '06:00', '05:00'])] })).status).toBe(400)
    expect((await put({ source: 'manual', rows: [{ ...rec(a.employeeId, ['08:00', null, null, '17:00']), date: addDays(today, 1) }] })).status).toBe(400)

    // Blank times clear the day
    const clear = await put({ source: 'manual', rows: [rec(b.employeeId, [null, null, null, null])] })
    expect(clear.body).toMatchObject({ saved: 0, cleared: 1 })
    expect((await as(hr).get('/apay/audit')).body[0].action).toBe('Edited time records')
  })

  it('shows AZONE requests to HR, and approved overtime requests become payable hours', async () => {
    const leonard = await login('leonard.forrosuelo@aznar.com', 'azone')
    const file = (kind: string, details: string) =>
      request(app).post('/azone/requests').set('Authorization', `Bearer ${leonard}`).send({ kind, details })
    const coe = (await file('coe', 'For my bank loan application')).body
    const ot = (await file('overtime', 'Stayed 3 hours for month-end closing')).body
    const study = (await file('study_leave', 'Board exam review in November')).body

    const inbox = (await as(hr).get('/apay/requests')).body
    expect(inbox.find((r: { id: string }) => r.id === ot.id)).toMatchObject({
      employeeName: 'Leonard Forrosuelo',
      kind: 'overtime',
      title: 'Overtime Request',
      details: 'Stayed 3 hours for month-end closing',
      status: 'pending',
    })

    const decide = (id: string, body: object) => as(hr).post(`/apay/requests/${id}/decision`, body)
    // Overtime needs the hours to pay; the future isn't allowed
    expect((await decide(ot.id, { status: 'approved' })).status).toBe(400)
    const today = manilaDate()
    expect((await decide(ot.id, { status: 'approved', overtime: { date: addDays(today, 2), hours: 3, kind: 'regular' } })).status).toBe(400)

    const approved = await decide(ot.id, { status: 'approved', overtime: { date: today, hours: 3, kind: 'regular' } })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body).toMatchObject({ status: 'approved', decidedBy: 'Ana Cruz', overtime: { date: today, hours: 3, kind: 'regular' } })
    const payable = (await as(hr).get('/apay/overtime')).body.find((o: { reason: string }) => o.reason === 'Stayed 3 hours for month-end closing')
    expect(payable).toMatchObject({ hours: 3, status: 'approved', employeeName: 'Leonard Forrosuelo' })

    expect((await decide(coe.id, { status: 'approved' })).body.status).toBe('approved')
    expect((await decide(study.id, { status: 'rejected' })).body.status).toBe('rejected')
    // Already decided
    expect((await decide(coe.id, { status: 'rejected' })).status).toBe(404)

    // The employee sees the outcome in AZONE
    const mine = (await request(app).get('/azone/requests').set('Authorization', `Bearer ${leonard}`)).body
    expect(Object.fromEntries(mine.map((r: { id: string; status: string }) => [r.id, r.status]))).toMatchObject({ [coe.id]: 'approved', [ot.id]: 'approved', [study.id]: 'rejected' })
    const notes = (await request(app).get('/azone/notifications').set('Authorization', `Bearer ${leonard}`)).body
    expect(notes[0]).toMatchObject({ kind: 'request', title: 'Study Leave rejected', link: '/app/requests' })
  })

  it('lets HR run compute → review → approve → release on its own', async () => {
    const periods = (await as(hr).get('/apay/periods')).body
    const open = periods.find((p: { status: string }) => p.status === 'draft')
    expect(open).toBeTruthy()

    const computed = await as(hr).post(`/apay/periods/${open.id}/compute`)
    expect(computed.status, JSON.stringify(computed.body)).toBe(200)
    expect(computed.body.status).toBe('computed')
    expect(computed.body.headcount).toBeGreaterThan(20)

    // HR can return a computed payroll back to draft (clears computed lines), then compute again
    const backToDraft = await as(hr).post(`/apay/periods/${open.id}/status`, { status: 'draft' })
    expect(backToDraft.status, JSON.stringify(backToDraft.body)).toBe(200)
    expect(backToDraft.body).toMatchObject({ status: 'draft', headcount: 0, net: '0.00' })
    expect((await as(hr).get(`/apay/periods/${open.id}/lines`)).body).toHaveLength(0)

    const recomputed = await as(hr).post(`/apay/periods/${open.id}/compute`)
    expect(recomputed.status, JSON.stringify(recomputed.body)).toBe(200)
    expect(recomputed.body.status).toBe('computed')

    const lines = (await as(hr).get(`/apay/periods/${open.id}/lines`)).body
    expect(sum(lines.map((l: { netPay: string }) => l.netPay))).toBe(recomputed.body.net)

    // Steps still can't be skipped
    expect((await as(hr).post(`/apay/periods/${open.id}/status`, { status: 'approved' })).status).toBe(409)
    expect((await as(hr).post(`/apay/periods/${open.id}/status`, { status: 'review' })).body.status).toBe('review')

    // The same HR account that computed it can approve it
    const approved = await as(hr).post(`/apay/periods/${open.id}/status`, { status: 'approved' })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.status).toBe('approved')
    expect(approved.body.approvedBy).toBe('Ana Cruz')

    // Approved payroll is locked
    expect((await as(hr).post(`/apay/periods/${open.id}/compute`)).status).toBe(409)
    const lockedEdit = await request(app)
      .put(`/apay/periods/${open.id}/attendance`)
      .set('Authorization', `Bearer ${hr}`)
      .send({ source: 'manual', rows: [{ employeeId: lines[0].employeeId, daysPresent: 0, absentDays: 0, lateMinutes: 0, paidLeaveDays: 0, unpaidLeaveDays: 0 }] })
    expect(lockedEdit.status).toBe(409)

    const released = await as(hr).post(`/apay/periods/${open.id}/status`, { status: 'released' })
    expect(released.body.status).toBe('released')

    // Days inside a released payroll can no longer be edited
    const lockedDay = await request(app)
      .put('/apay/attendance/daily')
      .set('Authorization', `Bearer ${hr}`)
      .send({ source: 'manual', rows: [{ employeeId: lines[0].employeeId, date: open.start, timeIn: '08:00', breakOut: null, breakIn: null, timeOut: '17:00' }] })
    expect(lockedDay.status).toBe(409)

    // The employee now sees the new payslip and a notification in AZONE
    const leonard = await login('leonard.forrosuelo@aznar.com', 'azone')
    const slips = (await request(app).get('/azone/payslips').set('Authorization', `Bearer ${leonard}`)).body
    expect(slips[0].periodEnd).toBe(open.end)
    const notes = (await request(app).get('/azone/notifications').set('Authorization', `Bearer ${leonard}`)).body
    expect(notes[0].kind).toBe('payslip')

    expect((await as(hr).get('/apay/audit')).body[0].action).toBe('Released payroll')
  })

  it('amortizes loans on release', async () => {
    const loan = (await as(hr).get('/apay/adjustments')).body.find((a: { name: string }) => a.name === 'SSS Salary Loan')
    expect(loan.balance).toBe('13750.00')
  })

  it('lets HR change settings', async () => {
    const res = await request(app)
      .put('/apay/settings')
      .set('Authorization', `Bearer ${hr}`)
      .send({ companyName: 'Aznar', graceMinutes: 5, roundLateTo: 1, requireTwoStepApproval: true, autoPublishToAzone: true })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
  })

  it('publishing an announcement notifies employees', async () => {
    const res = await as(hr).post('/apay/announcements', {
      category: 'HR',
      title: 'Test announcement',
      body: 'Hello everyone, this is a test.',
      status: 'published',
      audience: 'all',
    })
    expect(res.status).toBe(201)
    const leonard = await login('leonard.forrosuelo@aznar.com', 'azone')
    const notes = (await request(app).get('/azone/notifications').set('Authorization', `Bearer ${leonard}`)).body
    expect(notes[0].body).toBe('Test announcement')
  })

  it('rejects invalid ids and bodies cleanly', async () => {
    expect((await as(hr).get('/apay/employees/not-an-id')).status).toBe(404)
    expect((await as(hr).post('/apay/adjustments', { employeeId: 'x' })).status).toBe(400)
  })

  it('creates the AZONE account together with a new employee', async () => {
    const newHire = {
      employeeNo: 'AZN-2026-0999',
      firstName: 'Liza',
      lastName: 'Morales',
      email: 'Liza.Morales@aznar.com',
      position: 'Accounting Clerk',
      department: 'Finance',
      employmentType: 'Probationary',
      status: 'active',
      monthlyBasic: '22000.00',
      hireDate: '2026-10-01',
      taxStatus: 'S',
    }
    const before = (await as(hr).get('/apay/employees')).body.length
    const res = await as(hr).post('/apay/employees', newHire)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.employee).toMatchObject({ employeeNo: 'AZN-2026-0999', fullName: 'Liza Morales', email: 'liza.morales@aznar.com' })
    expect(res.body.account.email).toBe('liza.morales@aznar.com')
    expect(res.body.account.temporaryPassword).toMatch(/^[A-Za-z2-9]{12}$/)

    // The new hire can sign in to AZONE right away with the temporary password — but not to APAY
    const signIn = (app_: 'azone' | 'apay') =>
      request(app).post('/auth/login').send({ email: 'liza.morales@aznar.com', password: res.body.account.temporaryPassword, app: app_ })
    const azone = await signIn('azone')
    expect(azone.status, JSON.stringify(azone.body)).toBe(200)
    expect(azone.body.employee.fullName).toBe('Liza Morales')
    // …and must replace HR's temporary password on that first AZONE sign-in
    const [account] = await db().select().from(users).where(eq(users.email, 'liza.morales@aznar.com'))
    expect(account.mustChangePassword).toBe(true)
    expect((await signIn('apay')).status).toBe(403)

    // Duplicates are refused and nothing half-created is left behind
    expect((await as(hr).post('/apay/employees', { ...newHire, email: 'someone.else@aznar.com' })).status).toBe(409)
    expect((await as(hr).post('/apay/employees', { ...newHire, employeeNo: 'AZN-2026-0998', email: 'leonard.forrosuelo@aznar.com' })).status).toBe(409)
    expect((await as(hr).get('/apay/employees')).body.length).toBe(before + 1)
    expect((await as(hr).get('/apay/audit')).body[0].action).toBe('Added employee and AZONE account')
  })

  it('shows what employees keep in their AZONE profile — contact details and photo', async () => {
    const leonard = await login('leonard.forrosuelo@aznar.com', 'azone')
    const azone = (method: 'put' | 'patch', path: string, body: object) =>
      request(app)[method](path).set('Authorization', `Bearer ${leonard}`).send(body)
    const id = (await request(app).get('/azone/me').set('Authorization', `Bearer ${leonard}`)).body.id

    // Before a photo: the list says there's none, and the photo endpoint returns null
    const listed = (await as(hr).get('/apay/employees')).body.find((e: { id: string }) => e.id === id)
    expect(listed.avatarVersion).toBeNull()
    expect(listed).not.toHaveProperty('avatarUrl') // the list never carries image data
    expect((await as(hr).get(`/apay/employees/${id}/avatar`)).body).toEqual({ dataUrl: null })

    // The employee updates their profile in AZONE…
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    expect((await azone('put', '/azone/me/avatar', { dataUrl: png })).status).toBe(200)
    const contact = { phone: '0917 555 0101', address: '12 Mango Ave, Cebu City', emergencyContact: { name: 'Rosa Forrosuelo', relation: 'Mother', phone: '0917 555 0102' } }
    expect((await azone('patch', '/azone/me/contact', contact)).status).toBe(200)

    // …and APAY sees it
    const profile = (await as(hr).get(`/apay/employees/${id}`)).body
    expect(profile).toMatchObject({ fullName: 'Leonard Forrosuelo', phone: '0917 555 0101', address: '12 Mango Ave, Cebu City', avatarUrl: png })
    expect(profile.emergencyContact).toEqual(contact.emergencyContact)
    expect(profile).toHaveProperty('workSchedule')
    expect((await as(hr).get('/apay/employees')).body.find((e: { id: string }) => e.id === id).avatarVersion).toEqual(expect.any(String))
    expect((await as(hr).get(`/apay/employees/${id}/avatar`)).body).toEqual({ dataUrl: png })
  })
})
