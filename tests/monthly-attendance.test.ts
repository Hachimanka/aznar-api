import request from 'supertest'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db } from '../src/db/index.js'
import { attendance, employeeRequests, employees, holidays, leaves } from '../src/db/schema.js'
import { manilaInstant } from '../src/lib/dates.js'
import { seedDatabase } from '../src/seed/seed.js'

const PASSWORD = 'TestPassword@2026'
const app = createApp()

async function login(email: string, targetApp: 'azone' | 'apay') {
  const res = await request(app).post('/auth/login').send({ email, password: PASSWORD, app: targetApp })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.token as string
}

describe('Single-employee monthly attendance calendar & DTR', () => {
  let hrToken: string
  let empToken: string
  let employeeId: string

  beforeAll(async () => {
    await connectMemoryDb()
    await seedDatabase({ password: PASSWORD })
    hrToken = await login('hr@aznar.com', 'apay')
    empToken = await login('leonard.forrosuelo@aznar.com', 'azone')

    const [emp] = await db().select().from(employees).limit(1)
    const leo = (await request(app).get('/azone/me').set('Authorization', `Bearer ${empToken}`)).body
    employeeId = leo.id ?? emp.id

    // Seed a deterministic past month (August 2026) with every day-status case:
    // Aug 2026: Aug 1 = Sat (rest), Aug 2 = Sun (rest)
    // Aug 3 (Mon): Present (07:55 - 17:05)
    // Aug 4 (Tue): Late (08:30 - 17:05)
    // Aug 5 (Wed): Partial Day AM (08:00 - 12:00 -> 4.0h)
    // Aug 6 (Thu): Partial Day PM (13:00 - 17:00 -> 4.0h)
    // Aug 7 (Fri): Missing Punch (08:00 - null)
    // Aug 10 (Mon): Absent (no record)
    // Aug 11 (Tue): Approved Vacation Leave
    // Aug 12 (Wed): Approved Official Business
    // Aug 21 (Fri): Ninoy Aquino Day (Special Holiday)
    const month = '2026-08'
    await db()
      .insert(attendance)
      .values([
        {
          employeeId,
          date: `${month}-03`,
          timeIn: manilaInstant(`${month}-03`, 7, 55),
          breakOut: manilaInstant(`${month}-03`, 12, 0),
          breakIn: manilaInstant(`${month}-03`, 13, 0),
          timeOut: manilaInstant(`${month}-03`, 17, 5),
          source: 'biometric',
        },
        {
          employeeId,
          date: `${month}-04`,
          timeIn: manilaInstant(`${month}-04`, 8, 30),
          breakOut: manilaInstant(`${month}-04`, 12, 0),
          breakIn: manilaInstant(`${month}-04`, 13, 0),
          timeOut: manilaInstant(`${month}-04`, 17, 5),
          source: 'biometric',
        },
        {
          employeeId,
          date: `${month}-05`,
          timeIn: manilaInstant(`${month}-05`, 8, 0),
          timeOut: manilaInstant(`${month}-05`, 12, 0),
          source: 'manual',
        },
        {
          employeeId,
          date: `${month}-06`,
          timeIn: manilaInstant(`${month}-06`, 13, 0),
          timeOut: manilaInstant(`${month}-06`, 17, 0),
          source: 'azone',
        },
        {
          employeeId,
          date: `${month}-07`,
          timeIn: manilaInstant(`${month}-07`, 8, 0),
          timeOut: null,
          source: 'biometric',
        },
      ])
      .onConflictDoNothing()

    await db().insert(leaves).values({
      employeeId,
      type: 'vacation',
      startDate: `${month}-11`,
      endDate: `${month}-11`,
      days: 1,
      reason: 'Family trip',
      paid: true,
      status: 'approved',
    })

    await db().insert(employeeRequests).values({
      employeeId,
      kind: 'official_business',
      title: 'Official Business',
      details: 'Port authority visit',
      status: 'approved',
      startDate: `${month}-12`,
      endDate: `${month}-12`,
      data: { startDate: `${month}-12`, endDate: `${month}-12`, location: 'Cebu Port' },
    })

    await db()
      .insert(holidays)
      .values({ date: `${month}-21`, name: 'Ninoy Aquino Day', type: 'special' })
      .onConflictDoNothing()
  })

  it('classifies present, late, partial duty (AM/PM), missing punch, absent, leave, OB, holiday and rest days in APAY', async () => {
    const res = await request(app)
      .get(`/apay/employees/${employeeId}/attendance?month=2026-08`)
      .set('Authorization', `Bearer ${hrToken}`)
      .set('X-Company', 'ASC')

    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.month).toBe('2026-08')
    expect(res.body.days).toHaveLength(31)
    expect(res.body.employee.monthlyBasic).toBeDefined()

    const byDate = new Map<string, any>(res.body.days.map((d: any) => [d.date, d]))
    expect(byDate.get('2026-08-01').status).toBe('rest')
    expect(byDate.get('2026-08-03')).toMatchObject({ status: 'present', dutyWindow: 'full', hoursWorked: 8.2, lateMinutes: 0 })
    expect(byDate.get('2026-08-04')).toMatchObject({ status: 'late', dutyWindow: 'full', lateMinutes: 30 })
    expect(byDate.get('2026-08-05')).toMatchObject({ status: 'partial', dutyWindow: 'am', hoursWorked: 4 })
    expect(byDate.get('2026-08-06')).toMatchObject({ status: 'partial', dutyWindow: 'pm', hoursWorked: 4 })
    expect(byDate.get('2026-08-07')).toMatchObject({ status: 'incomplete', timeIn: '08:00', timeOut: null })
    expect(byDate.get('2026-08-10')).toMatchObject({ status: 'absent', hoursWorked: 0 })
    expect(byDate.get('2026-08-11')).toMatchObject({ status: 'leave', leaveType: 'vacation', leavePaid: true })
    expect(byDate.get('2026-08-12')).toMatchObject({ status: 'ob', officialBusiness: true, hoursWorked: 8 })
    expect(byDate.get('2026-08-21')).toMatchObject({ status: 'holiday', holidayName: 'Ninoy Aquino Day', holidayType: 'special' })

    expect(res.body.summary.partialDays).toBe(2)
    expect(res.body.summary.incompleteDays).toBe(1)
    expect(res.body.summary.leaveDays).toBe(1)
    expect(res.body.summary.obDays).toBe(1)
  })

  it('serves the same monthly calendar to AZONE without exposing salary', async () => {
    const res = await request(app)
      .get('/azone/attendance/calendar?month=2026-08')
      .set('Authorization', `Bearer ${empToken}`)

    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.employee.monthlyBasic).toBeUndefined()
    expect(res.body.days).toHaveLength(31)
    const partialDay = res.body.days.find((d: any) => d.date === '2026-08-05')
    expect(partialDay).toMatchObject({ status: 'partial', dutyWindow: 'am', hoursWorked: 4 })
  })
})
