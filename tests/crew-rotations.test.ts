import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { connectMemoryDb, disconnectDb } from '../src/db/index.js'
import { seedDatabase } from '../src/seed/seed.js'
import { addDays, manilaDate } from '../src/lib/dates.js'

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

describe('crew rotation plan', () => {
  let v1: string
  let v2: string
  let outgoing: string
  const today = manilaDate()

  it('plans a relief for a seafarer aboard and refuses bad plans', async () => {
    v1 = (await as('post', '/apay/vessels', { name: 'MV Rotation One', complement: 2 })).body.id
    v2 = (await as('post', '/apay/vessels', { name: 'MV Rotation Two', complement: 2 })).body.id
    const [a, b] = emps
    const embark = addDays(today, -60)
    outgoing = (await as('post', '/apay/crew', { employeeId: a.id, vesselId: v1, rank: 'Oiler', embarkDate: embark < a.hireDate ? a.hireDate : embark })).body.id

    // Open slot: nobody lined up yet
    const open = await as('post', '/apay/rotations', { vesselId: v1, rank: 'Oiler', plannedDate: addDays(today, 10), relievesId: outgoing })
    expect(open.status, JSON.stringify(open.body)).toBe(201)
    expect(open.body).toMatchObject({ status: 'planned', relievesRank: 'Oiler', overdue: false })
    expect(open.body.joiningEmployeeId).toBeUndefined()

    // One relief per seafarer, same vessel only
    expect((await as('post', '/apay/rotations', { vesselId: v1, rank: 'Oiler', plannedDate: addDays(today, 12), relievesId: outgoing })).status).toBe(409)
    expect((await as('post', '/apay/rotations', { vesselId: v2, rank: 'Oiler', plannedDate: addDays(today, 12) , relievesId: outgoing })).status).toBe(400)

    // Can't complete without a joiner, nor before the date
    expect((await as('post', `/apay/rotations/${open.body.id}/complete`, {})).status).toBe(400)
    const lined = await as('put', `/apay/rotations/${open.body.id}`, { vesselId: v1, rank: 'Oiler', plannedDate: addDays(today, 10), relievesId: outgoing, joiningEmployeeId: b.id })
    expect(lined.status).toBe(200)
    expect(lined.body.joiningEmployeeId).toBe(b.id)
    expect((await as('post', `/apay/rotations/${open.body.id}/complete`, {})).status).toBe(400)

    const list = await as('get', '/apay/rotations')
    expect(list.body.map((r: { id: string }) => r.id)).toContain(open.body.id)
  })

  it('completes a crew change: the relieved disembarks, the joiner embarks', async () => {
    const [a, b] = emps
    const r = (await as('get', '/apay/rotations')).body.find((x: { relievesId?: string }) => x.relievesId === outgoing)
    const done = await as('post', `/apay/rotations/${r.id}/complete`, { date: today, port: 'Cebu' })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body).toMatchObject({ status: 'completed', plannedDate: today, port: 'Cebu' })
    expect(done.body.stintId).toBeTruthy()

    const aStints = (await as('get', `/apay/crew?employeeId=${a.id}`)).body
    expect(aStints[0]).toMatchObject({ aboard: false, disembarkDate: today, disembarkReason: 'end_of_contract' })
    const bStints = (await as('get', `/apay/crew?employeeId=${b.id}`)).body
    expect(bStints[0]).toMatchObject({ aboard: true, vesselId: v1, rank: 'Oiler', embarkPort: 'Cebu' })
    expect((await as('get', `/apay/employees/${b.id}`)).body.department).toBe('MV Rotation One')

    // Completed changes stay on the record
    expect((await as('post', `/apay/rotations/${r.id}/cancel`)).status).toBe(409)
    expect((await as('delete', `/apay/rotations/${r.id}`)).status).toBe(409)
    expect((await as('get', '/apay/rotations?status=completed')).body.map((x: { id: string }) => x.id)).toContain(r.id)
  })

  it('moves a joiner from another vessel as a transfer, and cancels / deletes plans', async () => {
    const b = emps[1]
    const move = (await as('post', '/apay/rotations', { vesselId: v2, rank: 'Oiler', plannedDate: today, joiningEmployeeId: b.id })).body
    const done = await as('post', `/apay/rotations/${move.id}/complete`, {})
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    const bStints = (await as('get', `/apay/crew?employeeId=${b.id}`)).body
    expect(bStints.find((s: { vesselId: string }) => s.vesselId === v1)).toMatchObject({ aboard: false, disembarkReason: 'transfer' })
    expect(bStints.find((s: { vesselId: string }) => s.vesselId === v2)).toMatchObject({ aboard: true })

    const later = (await as('post', '/apay/rotations', { vesselId: v1, rank: 'Wiper', plannedDate: addDays(today, -3) })).body
    expect(later.overdue).toBe(true)
    expect((await as('post', `/apay/rotations/${later.id}/cancel`)).body.status).toBe('cancelled')
    expect((await as('put', `/apay/rotations/${later.id}`, { vesselId: v1, rank: 'Wiper', plannedDate: today })).status).toBe(409)
    expect((await as('delete', `/apay/rotations/${later.id}`)).status).toBe(204)
  })
})
