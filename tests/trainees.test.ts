import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { connectMemoryDb, disconnectDb } from '../src/db/index.js'
import { seedDatabase } from '../src/seed/seed.js'
import { addDays, manilaDate } from '../src/lib/dates.js'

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

describe('trainees', () => {
  const today = manilaDate()
  const start = addDays(today, -10)
  let ojt: string
  let apprentice: string

  it('adds apprentices and OJT students and lists them by kind', async () => {
    const a = await as('post', '/apay/trainees', {
      kind: 'apprentice',
      firstName: 'Ana',
      lastName: 'Reyes',
      startDate: start,
      trade: 'Welding NC II',
      agreementNo: 'TESDA-123',
      school: 'ignored for apprentices',
    })
    expect(a.status, JSON.stringify(a.body)).toBe(201)
    expect(a.body).toMatchObject({ kind: 'apprentice', trade: 'Welding NC II', school: '', hours: 0, progress: null })
    apprentice = a.body.id

    const o = await as('post', '/apay/trainees', {
      kind: 'ojt',
      firstName: 'Ben',
      lastName: 'Cruz',
      startDate: start,
      school: 'USC',
      course: 'BSIT',
      requiredHours: 486,
    })
    expect(o.status).toBe(201)
    ojt = o.body.id

    expect((await as('post', '/apay/trainees', { kind: 'ojt', firstName: 'X', lastName: 'Y', startDate: today, endDate: addDays(today, -1) })).status).toBe(400)

    const list = await as('get', '/apay/trainees?kind=ojt')
    expect(list.body.map((t: { id: string }) => t.id)).toEqual([ojt])
    expect((await as('get', '/apay/trainees')).body).toHaveLength(2)
  })

  it('records attendance with rendered hours and refuses bad days', async () => {
    const d1 = addDays(today, -2)
    const d2 = addDays(today, -1)
    const saved = await as('put', `/apay/trainees/${ojt}/attendance`, {
      rows: [
        { date: d1, timeIn: '08:00', breakOut: '12:00', breakIn: '13:00', timeOut: '17:00' },
        { date: d2, status: 'absent', timeIn: '08:00', remarks: 'Sick' },
      ],
    })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    expect(saved.body).toEqual({ saved: 2, cleared: 0 })

    const days = (await as('get', `/apay/trainees/${ojt}/attendance`)).body
    expect(days).toMatchObject([
      { date: d1, status: 'present', minutes: 480 },
      { date: d2, status: 'absent', timeIn: null, minutes: 0, remarks: 'Sick' },
    ])

    const t = (await as('get', `/apay/trainees/${ojt}`)).body
    expect(t).toMatchObject({ daysPresent: 1, absences: 1, hours: 8, progress: 2 })

    // Future day, before start date, out-of-order punches
    expect((await as('put', `/apay/trainees/${ojt}/attendance`, { rows: [{ date: addDays(today, 1), timeIn: '08:00' }] })).status).toBe(400)
    expect((await as('put', `/apay/trainees/${ojt}/attendance`, { rows: [{ date: addDays(start, -1), timeIn: '08:00' }] })).status).toBe(400)
    expect((await as('put', `/apay/trainees/${ojt}/attendance`, { rows: [{ date: d1, timeIn: '08:00', breakOut: '12:00' }] })).status).toBe(400)

    // Blank present day clears it; deleting a day works once
    expect((await as('put', `/apay/trainees/${ojt}/attendance`, { rows: [{ date: d1 }] })).body).toEqual({ saved: 0, cleared: 1 })
    expect((await as('delete', `/apay/trainees/${ojt}/attendance/${d2}`)).status).toBe(204)
    expect((await as('delete', `/apay/trainees/${ojt}/attendance/${d2}`)).status).toBe(404)
  })

  it('removes a trainee with their attendance', async () => {
    await as('put', `/apay/trainees/${apprentice}/attendance`, { rows: [{ date: today, timeIn: '08:00', timeOut: '12:00' }] })
    expect((await as('delete', `/apay/trainees/${apprentice}`)).status).toBe(204)
    expect((await as('get', `/apay/trainees/${apprentice}`)).status).toBe(404)
  })
})
