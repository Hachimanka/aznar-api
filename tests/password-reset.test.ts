import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { connectMemoryDb, disconnectDb } from '../src/db/index.js'
import { seedDatabase } from '../src/seed/seed.js'

const PASSWORD = 'Test@12345'
const EMPLOYEE = 'leonard.forrosuelo@aznar.com'
const app = createApp()
let hr = ''

const login = (email: string, password: string, appName: 'azone' | 'apay') => request(app).post('/auth/login').send({ email, password, app: appName })
const asHr = () => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${hr}`),
  post: (url: string) => request(app).post(url).set('Authorization', `Bearer ${hr}`).send({}),
})

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await login('hr@aznar.com', PASSWORD, 'apay')).body.token
})

afterAll(async () => {
  await disconnectDb()
})

describe('forgot password (HR-issued temporary password)', () => {
  it('answers the same for unknown emails and creates nothing', async () => {
    expect((await request(app).post('/auth/forgot-password').send({ email: 'nobody@aznar.com' })).status).toBe(204)
    expect((await asHr().get('/apay/password-resets')).body).toEqual([])
  })

  it('rejects a malformed email', async () => {
    expect((await request(app).post('/auth/forgot-password').send({ email: 'not-an-email' })).status).toBe(400)
  })

  it('queues one request per employee for HR', async () => {
    expect((await request(app).post('/auth/forgot-password').send({ email: EMPLOYEE.toUpperCase() })).status).toBe(204)
    expect((await request(app).post('/auth/forgot-password').send({ email: EMPLOYEE })).status).toBe(204)
    const list = (await asHr().get('/apay/password-resets')).body
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ email: EMPLOYEE, name: expect.any(String), employeeNo: expect.any(String) })
  })

  it('keeps the queue HR-only', async () => {
    const employee = (await login(EMPLOYEE, PASSWORD, 'azone')).body.token
    expect((await request(app).get('/apay/password-resets').set('Authorization', `Bearer ${employee}`)).status).not.toBe(200)
    expect((await request(app).get('/apay/password-resets')).status).toBe(401)
  })

  it('issues a working temporary password and closes the request', async () => {
    const [req] = (await asHr().get('/apay/password-resets')).body
    const res = await asHr().post(`/apay/password-resets/${req.id}/resolve`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const temp = res.body.temporaryPassword as string
    expect(temp).toMatch(/^[A-Za-z2-9]{12}$/)

    expect((await login(EMPLOYEE, PASSWORD, 'azone')).status).toBe(401)
    expect((await login(EMPLOYEE, temp, 'azone')).status).toBe(200)

    expect((await asHr().get('/apay/password-resets')).body).toEqual([])
    expect((await asHr().post(`/apay/password-resets/${req.id}/resolve`)).status).toBe(404) // only once
    expect((await asHr().get('/apay/audit')).body[0].action).toBe('Issued a temporary password')
  })

  it('lets HR dismiss a request without changing the password', async () => {
    // The earlier request is closed, so the same employee can ask again
    await request(app).post('/auth/forgot-password').send({ email: EMPLOYEE })
    const list = (await asHr().get('/apay/password-resets')).body
    expect(list).toHaveLength(1)
    expect((await asHr().post(`/apay/password-resets/${list[0].id}/dismiss`)).status).toBe(204)
    expect((await asHr().get('/apay/password-resets')).body).toEqual([])
    expect((await login(EMPLOYEE, PASSWORD, 'azone')).status).toBe(401) // still the temporary password from before
  })
})

describe('forced password change after an HR-issued password', () => {
  let temp = ''
  let token = ''
  const me = (t: string) => request(app).get('/azone/me').set('Authorization', `Bearer ${t}`)
  const change = (t: string, body: object) => request(app).post('/azone/me/password').set('Authorization', `Bearer ${t}`).send(body)

  beforeAll(async () => {
    await request(app).post('/auth/forgot-password').send({ email: EMPLOYEE })
    const [req] = (await asHr().get('/apay/password-resets')).body
    temp = (await asHr().post(`/apay/password-resets/${req.id}/resolve`)).body.temporaryPassword
  })

  it('flags the sign-in and blocks the rest of AZONE until changed', async () => {
    const res = await login(EMPLOYEE, temp, 'azone')
    expect(res.status).toBe(200)
    expect(res.body.mustChangePassword).toBe(true)
    token = res.body.token
    expect((await me(token)).status).toBe(403)
    expect((await request(app).get('/azone/payslips').set('Authorization', `Bearer ${token}`)).status).toBe(403)
  })

  it('rejects a wrong current password, weak passwords and reusing the temporary one', async () => {
    expect((await change(token, { currentPassword: 'wrong-one', newPassword: 'NewPass2026' })).status).toBe(400)
    expect((await change(token, { currentPassword: temp, newPassword: 'short1' })).status).toBe(400)
    expect((await change(token, { currentPassword: temp, newPassword: 'onlyletters' })).status).toBe(400)
    expect((await change(token, { currentPassword: temp, newPassword: '1234567890' })).status).toBe(400)
    expect((await change(token, { currentPassword: temp, newPassword: temp })).status).toBe(400)
  })

  it('changes it, returns a working token and clears the flag', async () => {
    const res = await change(token, { currentPassword: temp, newPassword: 'NewPass2026' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.mustChangePassword).toBe(false)
    expect((await me(res.body.token)).status).toBe(200)

    expect((await login(EMPLOYEE, temp, 'azone')).status).toBe(401)
    const again = await login(EMPLOYEE, 'NewPass2026', 'azone')
    expect(again.status).toBe(200)
    expect(again.body.mustChangePassword).toBe(false)
    expect((await me(again.body.token)).status).toBe(200)
  })

  it('does not affect normal sign-ins', async () => {
    const res = await login('hr@aznar.com', PASSWORD, 'apay')
    expect(res.status).toBe(200)
  })
})
