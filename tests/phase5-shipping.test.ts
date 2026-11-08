import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { employeeRecords, licenseAlerts, notifications } from '../src/db/schema.js'
import { seedDatabase } from '../src/seed/seed.js'
import { addDays, manilaDate } from '../src/lib/dates.js'
import { overlaps, runLicenseAlerts, stintDays } from '../src/services/shipping.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
let emps: { id: string; hireDate: string }[]
const as = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) =>
  request(app)[method](path).set('Authorization', `Bearer ${hr}`).send(body)

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await request(app).post('/auth/login').send({ email: 'hr@aznar.com', password: PASSWORD, app: 'apay' })).body.token
  emps = (await as('get', '/apay/employees')).body.filter((e: { status: string }) => e.status === 'active')
})
afterAll(async () => {
  await disconnectDb()
})

describe('stint rules', () => {
  it('counts days aboard inclusively and detects overlaps (a same-day transfer is fine)', () => {
    expect(stintDays({ embarkDate: '2026-01-01', disembarkDate: '2026-01-31' })).toBe(31)
    expect(stintDays({ embarkDate: '2026-01-01', disembarkDate: null }, '2026-01-10')).toBe(10)
    expect(overlaps({ embarkDate: '2026-01-01', disembarkDate: '2026-02-01' }, { embarkDate: '2026-02-01', disembarkDate: null })).toBe(false)
    expect(overlaps({ embarkDate: '2026-01-01', disembarkDate: '2026-02-01' }, { embarkDate: '2026-01-15', disembarkDate: null })).toBe(true)
    expect(overlaps({ embarkDate: '2026-01-01', disembarkDate: null }, { embarkDate: '2026-05-01', disembarkDate: '2026-05-02' })).toBe(true)
  })
})

describe('vessels and crew', () => {
  let v1: string
  let v2: string
  it('adds vessels and refuses duplicate names or bad IMO numbers', async () => {
    const a = await as('post', '/apay/vessels', { name: 'MV Aznar Star', imoNo: '9123456', type: 'roro', complement: 3 })
    expect(a.status).toBe(201)
    v1 = a.body.id
    v2 = (await as('post', '/apay/vessels', { name: 'MV Aznar Pearl', type: 'passenger' })).body.id
    expect((await as('post', '/apay/vessels', { name: 'MV Aznar Star' })).status).toBe(409)
    expect((await as('post', '/apay/vessels', { name: 'MV Bad', imoNo: '123' })).status).toBe(400)
  })

  it('records embarkation, refuses overlaps, transfers and reports movement', async () => {
    const e = emps[0]
    const start = addDays(manilaDate(), -40)
    const on = await as('post', '/apay/crew', { employeeId: e.id, vesselId: v1, rank: 'Able Seaman', embarkDate: start, embarkPort: 'Cebu' })
    expect(on.status, JSON.stringify(on.body)).toBe(201)
    expect(on.body).toMatchObject({ aboard: true, vesselName: 'MV Aznar Star', days: 41 })

    // On one vessel at a time
    const clash = await as('post', '/apay/crew', { employeeId: e.id, vesselId: v2, rank: 'Able Seaman', embarkDate: addDays(start, 5) })
    expect(clash.status).toBe(409)
    // Disembarking needs a reason
    expect((await as('post', '/apay/crew', { employeeId: e.id, vesselId: v2, rank: 'AB', embarkDate: '2020-01-01', disembarkDate: '2020-02-01' })).status).toBe(400)

    const t = await as('post', `/apay/crew/${on.body.id}/disembark`, { date: addDays(start, 20), port: 'Manila', reason: 'transfer', transferTo: { vesselId: v2, rank: 'Bosun' } })
    expect(t.status, JSON.stringify(t.body)).toBe(200)
    expect(t.body.closed).toMatchObject({ disembarkDate: addDays(start, 20), disembarkReason: 'transfer', aboard: false })
    expect(t.body.next).toMatchObject({ vesselId: v2, rank: 'Bosun', embarkDate: addDays(start, 20), aboard: true })

    const history = (await as('get', `/apay/crew?employeeId=${e.id}`)).body
    expect(history.map((h: { vesselName: string }) => h.vesselName)).toEqual(['MV Aznar Pearl', 'MV Aznar Star'])

    const vessels = (await as('get', '/apay/vessels')).body
    expect(vessels.find((v: { id: string }) => v.id === v2).aboard).toBe(1)
    expect(vessels.find((v: { id: string }) => v.id === v1).aboard).toBe(0)

    const movement = (await as('get', `/apay/reports/crew-movement?from=${addDays(start, -1)}&to=${manilaDate()}`)).body
    expect(movement.rows.length).toBe(2)
    const manning = (await as('get', '/apay/reports/vessel-manning')).body
    expect(manning.rows.find((r: { vessel: string }) => r.vessel === 'MV Aznar Star')).toMatchObject({ complement: 3, aboard: 0, gap: 3 })
  })
})

describe('cadetship', () => {
  it('moves a cadet through the lifecycle with checks at each step', async () => {
    const vessel = (await as('post', '/apay/vessels', { name: 'MV Cadet Trainer' })).body
    const c = await as('post', '/apay/cadets', { firstName: 'Juan', lastName: 'Dela Cruz', school: 'Cebu Maritime Academy', course: 'bsmt', batch: '2026' })
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ stage: 'applicant', seaDays: 0 })
    const move = (stage: string, note = '') => as('post', `/apay/cadets/${c.body.id}/stage`, { stage, note })

    expect((await move('onboard')).status).toBe(409) // must be screened and accepted first
    expect((await move('screening')).body.stage).toBe('screening')
    expect((await move('accepted')).body.stage).toBe('accepted')
    expect((await move('onboard')).status).toBe(400) // vessel and embarkation needed

    const embark = addDays(manilaDate(), -100)
    await as('put', `/apay/cadets/${c.body.id}`, { ...c.body, vesselId: vessel.id, embarkDate: embark })
    const onboard = (await move('onboard')).body
    expect(onboard).toMatchObject({ stage: 'onboard', vesselName: 'MV Cadet Trainer', seaDays: 101 })

    expect((await move('completed')).status).toBe(400) // short of 365 sea days without a note
    const done = (await move('completed', 'Completed early — school approved')).body
    expect(done.stage).toBe('completed')
    expect(done.disembarkDate).toBe(manilaDate())
    expect((await move('hired')).status).toBe(400) // needs a linked 201 file
    expect(done.stageHistory.map((h: { stage: string }) => h.stage)).toEqual(['applicant', 'screening', 'accepted', 'onboard', 'completed'])
  })
})

describe('license expiry', () => {
  it('lists expiring licenses and notifies each threshold once', async () => {
    const e = emps[1]
    const add = (name: string, days: number) =>
      db()
        .insert(employeeRecords)
        .values({ employeeId: e.id, kind: 'certification', data: { name, number: 'X1', issuedBy: 'MARINA', issueDate: '2021-01-01', expiryDate: addDays(manilaDate(), days), remarks: '' } })
        .returning()
    const [soon] = await add('STCW Basic Training', 20)
    await add('Seafarer’s ID', 45)
    await add('COC', 400)
    const [gone] = await add('Medical Fitness', -3)

    const list = (await as('get', '/apay/licenses?days=90')).body
    const mine = list.filter((l: { employeeId: string }) => l.employeeId === e.id)
    expect(mine.map((l: { name: string }) => l.name)).toEqual(['Medical Fitness', 'STCW Basic Training', 'Seafarer’s ID'])
    expect(mine[0].state).toBe('expired')

    // Opening the list already sent the alerts; running again sends nothing new
    expect((await runLicenseAlerts()).sent).toBe(0)
    const alerts = await db().select().from(licenseAlerts)
    expect(alerts.find((a) => a.recordId === soon.id)?.threshold).toBe(30)
    expect(alerts.find((a) => a.recordId === gone.id)?.threshold).toBe(0)
    const notes = await db().select().from(notifications).where(eq(notifications.employeeId, e.id))
    expect(notes.filter((n) => n.kind === 'license').length).toBe(3)
  })

  it('the cron endpoint needs the secret', async () => {
    expect((await request(app).get('/cron/license-alerts')).status).toBe(403)
    expect((await request(app).get('/cron/license-alerts').set('Authorization', 'Bearer wrong')).status).toBe(403)
  })
})
