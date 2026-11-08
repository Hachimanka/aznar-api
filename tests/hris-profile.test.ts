import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { connectMemoryDb, disconnectDb } from '../src/db/index.js'
import { seedDatabase } from '../src/seed/seed.js'
import { movementFor } from '../src/services/employeeRecords.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
let empId: string

const as = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) =>
  request(app)[method](path).set('Authorization', `Bearer ${hr}`).send(body)

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await request(app).post('/auth/login').send({ email: 'hr@aznar.com', password: PASSWORD, app: 'apay' })).body.token
  empId = (await as('get', '/apay/employees')).body[0].id
})

afterAll(async () => {
  await disconnectDb()
})

describe('HRIS employee profile', () => {
  it('saves the new personal and employment fields, and leaves them alone when a client omits them', async () => {
    const e = (await as('get', `/apay/employees/${empId}`)).body
    const body = {
      ...e,
      middleName: 'Santos',
      gender: 'female',
      civilStatus: 'married',
      permanentAddress: 'Brgy. Poblacion, Dumaguete City',
      spouseName: 'Mark Reyes',
      level: 'Supervisor',
      payBasis: 'monthly',
      skills: ['Excel', 'Excel', 'Forklift operation'],
    }
    expect((await as('put', `/apay/employees/${empId}`, body)).status).toBe(200)
    const after = (await as('get', `/apay/employees/${empId}`)).body
    expect(after).toMatchObject({ middleName: 'Santos', gender: 'female', civilStatus: 'married', spouseName: 'Mark Reyes', level: 'Supervisor' })
    expect(after.skills).toEqual(['Excel', 'Forklift operation'])

    // An older client sends only the original fields: the new ones are kept
    const { middleName, gender, civilStatus, permanentAddress, spouseName, level, payBasis, skills, ...legacy } = body
    void [middleName, gender, civilStatus, permanentAddress, spouseName, level, payBasis, skills]
    expect((await as('put', `/apay/employees/${empId}`, legacy)).status).toBe(200)
    expect((await as('get', `/apay/employees/${empId}`)).body.spouseName).toBe('Mark Reyes')
  })

  it('rejects invalid profile values', async () => {
    const e = (await as('get', `/apay/employees/${empId}`)).body
    expect((await as('put', `/apay/employees/${empId}`, { ...e, civilStatus: 'complicated' })).status).toBe(400)
  })
})

describe('201 file records', () => {
  it('adds, lists, edits and deletes records with per-kind validation', async () => {
    const add = await as('post', `/apay/employees/${empId}/records`, {
      kind: 'certification',
      data: { name: 'STCW Basic Safety Training', number: 'BST-123', issueDate: '2024-01-10', expiryDate: '2029-01-10', extra: 'dropped' },
    })
    expect(add.status, JSON.stringify(add.body)).toBe(201)
    expect(add.body.data).toMatchObject({ name: 'STCW Basic Safety Training', expiryDate: '2029-01-10', issuedBy: '' })
    expect(add.body.data).not.toHaveProperty('extra')

    const list = (await as('get', `/apay/employees/${empId}/records`)).body
    expect(list.some((r: { id: string }) => r.id === add.body.id)).toBe(true)

    const edit = await as('put', `/apay/employees/${empId}/records/${add.body.id}`, { data: { ...add.body.data, issuedBy: 'MARINA' } })
    expect(edit.body.data.issuedBy).toBe('MARINA')

    expect((await as('delete', `/apay/employees/${empId}/records/${add.body.id}`)).status).toBe(204)
    expect((await as('get', `/apay/employees/${empId}/records`)).body.some((r: { id: string }) => r.id === add.body.id)).toBe(false)
    expect((await as('get', '/apay/audit')).body[0].action).toBe('Deleted certification / license record')
  })

  it('validates each kind', async () => {
    const bad = (kind: string, data: object) => as('post', `/apay/employees/${empId}/records`, { kind, data })
    expect((await bad('education', { level: 'kindergarten', school: 'X' })).status).toBe(400)
    expect((await bad('education', { level: 'college', school: 'Silliman University', yearGraduated: '15' })).status).toBe(400)
    expect((await bad('medical', { examDate: 'yesterday', type: 'Annual', result: 'fit' })).status).toBe(400)
    expect((await bad('training', { title: '' })).status).toBe(400)
    expect((await bad('nope', { name: 'x' })).status).toBe(400)
    expect((await bad('appraisal', { period: '2026 H1', rating: 4.5 })).status).toBe(201)
  })

  it('does not reach another employee’s record through a different employee URL', async () => {
    const other = (await as('get', '/apay/employees')).body[1].id
    const rec = (await as('post', `/apay/employees/${empId}/records`, { kind: 'child', data: { name: 'Ana Reyes' } })).body
    expect((await as('delete', `/apay/employees/${other}/records/${rec.id}`)).status).toBe(404)
  })

  it('logs movement automatically when position, rate or status changes — and keeps it read-only', async () => {
    const e = (await as('get', `/apay/employees/${empId}`)).body
    await as('put', `/apay/employees/${empId}`, { ...e, position: 'Senior ' + e.position, monthlyBasic: '99999.00' })
    const moves = (await as('get', `/apay/employees/${empId}/records`)).body.filter((r: { kind: string }) => r.kind === 'movement')
    expect(moves[0]).toMatchObject({ auto: true, data: { type: 'position_change' } })
    expect(moves[0].data.details).toContain('Monthly basic')
    expect(moves[0].data.details).toContain('₱99999.00')
    expect((await as('delete', `/apay/employees/${empId}/records/${moves[0].id}`)).status).toBe(403)

    // Saving without tracked changes adds nothing
    const again = (await as('get', `/apay/employees/${empId}`)).body
    await as('put', `/apay/employees/${empId}`, { ...again, spouseName: 'Someone' })
    const after = (await as('get', `/apay/employees/${empId}/records`)).body.filter((r: { kind: string }) => r.kind === 'movement')
    expect(after.length).toBe(moves.length)
  })

  it('records the hire when an employee is added', async () => {
    const res = await as('post', '/apay/employees', {
      employeeNo: 'AZN-2026-0777',
      firstName: 'Paolo',
      lastName: 'Lim',
      email: 'paolo.lim@aznar.com',
      position: 'Deck Cadet',
      department: 'Operations',
      employmentType: 'Probationary',
      status: 'active',
      monthlyBasic: '15000',
      hireDate: '2026-11-03',
      taxStatus: 'S',
    })
    expect(res.status).toBe(201)
    const recs = (await as('get', `/apay/employees/${res.body.employee.id}/records`)).body
    expect(recs).toEqual([expect.objectContaining({ kind: 'movement', auto: true, data: expect.objectContaining({ type: 'hire', effectiveDate: '2026-11-03' }) })])
  })
})

describe('movementFor', () => {
  const base = { position: 'Clerk', department: 'Finance', employmentType: 'Regular', status: 'active', monthlyBasic: '20000.00', payBasis: 'monthly', level: '' } as const
  it('picks the most significant change', () => {
    expect(movementFor(base, { ...base })).toBeNull()
    expect(movementFor(base, { ...base, monthlyBasic: '20000' })).toBeNull()
    expect(movementFor(base, { ...base, status: 'resigned', department: 'IT' })?.type).toBe('separation')
    expect(movementFor(base, { ...base, department: 'IT', position: 'Dev' })?.type).toBe('transfer')
    expect(movementFor(base, { ...base, monthlyBasic: '21000.00' })?.type).toBe('salary_adjustment')
    expect(movementFor(base, { ...base, employmentType: 'Probationary' })?.type).toBe('status_change')
  })
})
