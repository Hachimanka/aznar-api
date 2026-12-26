import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { connectMemoryDb, db, disconnectDb } from '../src/db/index.js'
import { employees, users } from '../src/db/schema.js'
import { seedDatabase } from '../src/seed/seed.js'

const PASSWORD = 'Test@12345'
const app = createApp()
let hr: string
const asHr = (method: 'get' | 'post' | 'put', path: string, body?: object) => request(app)[method](path).set('Authorization', `Bearer ${hr}`).send(body)

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
  hr = (await request(app).post('/auth/login').send({ email: 'hr@aznar.com', password: PASSWORD, app: 'apay' })).body.token
})
afterAll(async () => {
  await disconnectDb()
})

describe('APAY: new staff must change the temporary password', () => {
  let temp: string
  let accountId: string
  let token: string

  it('flags the new account and blocks APAY until the password is changed', async () => {
    const add = await asHr('post', '/apay/access/accounts', { name: 'New HR', email: 'new.finance@aznar.com', role: 'hr' })
    expect(add.status, JSON.stringify(add.body)).toBe(201)
    temp = add.body.temporaryPassword
    accountId = add.body.account.id

    const login = await request(app).post('/auth/login').send({ email: 'new.finance@aznar.com', password: temp, app: 'apay' })
    expect(login.status).toBe(200)
    expect(login.body.mustChangePassword).toBe(true)
    token = login.body.token

    const blocked = await request(app).get('/apay/employees').set('Authorization', `Bearer ${token}`)
    expect(blocked.status).toBe(403)
    expect(blocked.body.message).toMatch(/new password/i)
  })

  it('refuses a wrong current password or reusing it, then opens APAY', async () => {
    const change = (body: object) => request(app).post('/apay/me/password').set('Authorization', `Bearer ${token}`).send(body)
    expect((await change({ currentPassword: 'wrong', newPassword: 'Fresh1234' })).status).toBe(400)
    expect((await change({ currentPassword: temp, newPassword: temp })).status).toBe(400)
    expect((await change({ currentPassword: temp, newPassword: 'short' })).status).toBe(400)

    const ok = await change({ currentPassword: temp, newPassword: 'Fresh1234' })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.mustChangePassword).toBe(false)
    expect((await request(app).get('/apay/employees').set('Authorization', `Bearer ${ok.body.token}`)).status).toBe(200)

    const again = await request(app).post('/auth/login').send({ email: 'new.finance@aznar.com', password: 'Fresh1234', app: 'apay' })
    expect(again.body.mustChangePassword).toBe(false)
    token = again.body.token
  })

  it('cuts off a deactivated account immediately', async () => {
    expect((await asHr('put', `/apay/access/accounts/${accountId}`, { active: false })).status).toBe(200)
    const res = await request(app).get('/apay/employees').set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(401)
  })
})

describe('AZONE: resigned employees lose access immediately', () => {
  it('ends an open session as soon as the employee is marked resigned', async () => {
    const login = await request(app).post('/auth/login').send({ email: 'leonard.forrosuelo@aznar.com', password: PASSWORD, app: 'azone' })
    expect(login.status).toBe(200)
    const token = login.body.token
    expect((await request(app).get('/azone/me').set('Authorization', `Bearer ${token}`)).status).toBe(200)

    const [u] = await db().select().from(users).where(eq(users.email, 'leonard.forrosuelo@aznar.com'))
    await db().update(employees).set({ status: 'resigned' }).where(eq(employees.id, u.employeeId!))

    const after = await request(app).get('/azone/me').set('Authorization', `Bearer ${token}`)
    expect(after.status).toBe(401)
    expect(after.body.message).toMatch(/access has ended/i)
    // And they can't sign in again
    expect((await request(app).post('/auth/login').send({ email: 'leonard.forrosuelo@aznar.com', password: PASSWORD, app: 'azone' })).status).toBe(403)
  })
})

describe('rate limiting', () => {
  it('ignores client-supplied IP headers, so the sign-in limit can’t be dodged', async () => {
    const { clientIp } = await import('../src/lib/rateLimit.js')
    const req = { headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' }, ip: '10.0.0.1', socket: {} } as never
    expect(clientIp(req)).toBe('10.0.0.1')
  })

  it('enforces Cloudflare edge rate limits on POST /auth/* and preserves CORS on 429', async () => {
    const { checkEdgeAuthRateLimit } = await import('../src/lib/edgeRateLimit.js')
    const seen: string[] = []
    const env = {
      AUTH_LOGIN_LIMITER: {
        async limit({ key }: { key: string }) {
          seen.push(key)
          return { success: false }
        },
      },
      AUTH_RESET_LIMITER: {
        async limit({ key }: { key: string }) {
          seen.push(key)
          return { success: false }
        },
      },
    }
    const origins = ['https://apay.aznar.app', 'https://azone.aznar.app']

    // Blocked login returns 429 with CORS headers for allowed origin (including trailing slash)
    const loginRes = await checkEdgeAuthRateLimit(
      new Request('https://api.aznar.app/auth/login/', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.10', origin: 'https://apay.aznar.app' },
      }),
      env,
      origins,
    )
    expect(loginRes?.status).toBe(429)
    expect(loginRes?.headers.get('access-control-allow-origin')).toBe('https://apay.aznar.app')
    expect(loginRes?.headers.get('access-control-allow-credentials')).toBe('true')
    expect(loginRes?.headers.get('retry-after')).toBe('60')
    expect(await loginRes?.json()).toMatchObject({ message: expect.stringMatching(/too many sign-in attempts/i) })

    // Blocked password-reset route uses reset limiter and omits CORS for untrusted origins
    const resetRes = await checkEdgeAuthRateLimit(
      new Request('https://api.aznar.app/auth/apay/forgot-password', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.10', origin: 'https://evil.example' },
      }),
      env,
      origins,
    )
    expect(resetRes?.status).toBe(429)
    expect(resetRes?.headers.get('access-control-allow-origin')).toBeNull()

    // Non-POST (e.g. CORS preflight) and non-auth routes pass through untouched
    expect(await checkEdgeAuthRateLimit(new Request('https://api.aznar.app/auth/login', { method: 'OPTIONS' }), env, origins)).toBeNull()
    expect(await checkEdgeAuthRateLimit(new Request('https://api.aznar.app/apay/employees', { method: 'POST' }), env, origins)).toBeNull()

    expect(seen).toEqual(['login:203.0.113.10', 'reset:203.0.113.10'])
  })
})
