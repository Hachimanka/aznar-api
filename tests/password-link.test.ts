import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import type { Mail } from '../src/services/mailer.js'

const sent: Mail[] = []
vi.mock('../src/services/mailer.js', () => ({ sendMail: async (m: Mail) => void sent.push(m) }))

const { createApp } = await import('../src/app.js')
const { connectMemoryDb, db, disconnectDb } = await import('../src/db/index.js')
const { passwordResetTokens } = await import('../src/db/schema.js')
const { seedDatabase } = await import('../src/seed/seed.js')

const PASSWORD = 'Test@12345'
const app = createApp()
const forgot = (email: string) => request(app).post('/auth/apay/forgot-password').send({ email })
const reset = (token: string, password: string) => request(app).post('/auth/apay/reset-password').send({ token, password })
const login = (password: string) => request(app).post('/auth/login').send({ email: 'hr@aznar.com', password, app: 'apay' })
const tokenFrom = (mail: Mail) => new URL(mail.text.match(/https?:\/\/\S+/)![0]).searchParams.get('token')!

beforeAll(async () => {
  await connectMemoryDb()
  await seedDatabase({ password: PASSWORD })
})
afterAll(async () => {
  await disconnectDb()
})
beforeEach(() => {
  sent.length = 0
})

describe('APAY forgot password by email', () => {
  it('emails HR a one-time link, and answers the same for unknown or non-HR emails', async () => {
    expect((await forgot('hr@aznar.com')).status).toBe(204)
    expect((await forgot('nobody@aznar.com')).status).toBe(204)
    expect((await forgot('leonard.forrosuelo@aznar.com')).status).toBe(204) // employee account: AZONE only
    await new Promise((r) => setTimeout(r, 50))
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe('hr@aznar.com')
    expect(sent[0].text).toContain('/reset-password?token=')
  })

  it('sets the new password once, enforces the rules, and leaves only the newest link usable', async () => {
    await forgot('hr@aznar.com')
    await forgot('hr@aznar.com')
    await new Promise((r) => setTimeout(r, 50))
    const [older, newer] = sent.map(tokenFrom)

    expect((await reset(newer, 'short1')).status).toBe(400)
    expect((await reset(newer, 'no-numbers-here')).status).toBe(400)
    expect((await reset(older, 'Brand-new-pass-1')).status).toBe(400)

    expect((await reset(newer, 'Brand-new-pass-1')).status).toBe(204)
    expect((await login('Brand-new-pass-1')).status).toBe(200)
    expect((await login(PASSWORD)).status).toBe(401)
    // A used link can't be replayed
    expect((await reset(newer, 'Another-pass-2')).status).toBe(400)
  })

  it('rejects expired links', async () => {
    await forgot('hr@aznar.com')
    await new Promise((r) => setTimeout(r, 50))
    await db().update(passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) })
    expect((await reset(tokenFrom(sent[0]), 'Late-pass-3')).status).toBe(400)
  })

  it('leaves the AZONE reset-request endpoint at /auth/forgot-password working', async () => {
    expect((await request(app).post('/auth/forgot-password').send({ email: 'leonard.forrosuelo@aznar.com' })).status).toBe(204)
    expect(sent).toHaveLength(0)
  })
})
