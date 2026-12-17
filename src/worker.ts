import http from 'node:http'
import bcrypt from 'bcryptjs'
import { httpServerHandler } from 'cloudflare:node'
import { createApp } from './app.js'
import { applyRuntimeEnv, config } from './config.js'
import { runWithRequestDb } from './db/index.js'
import { runLicenseAlerts } from './services/shipping.js'

bcrypt.setRandomFallback((len) => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(len))))

const PORT = 8787
const app = createApp()
const server = http.createServer(app)
server.listen(PORT)

const expressHandler = httpServerHandler({ port: PORT })

type WorkerEnv = Record<string, string | undefined>
type WorkerCtx = { waitUntil: (promise: Promise<unknown>) => void }

/**
 * Cloudflare Workers production entry point for aznar-api.
 * - Routes every HTTP request into the existing Express app via `cloudflare:node`.
 * - Gives each request its own request-scoped Postgres client via AsyncLocalStorage.
 * - Runs the daily license-alerts job natively via Cloudflare Cron Triggers (`wrangler.jsonc`).
 */
export default {
  async fetch(request: Request, env: WorkerEnv, ctx: WorkerCtx): Promise<Response> {
    applyRuntimeEnv(env)

    const url = new URL(request.url)
    if (url.pathname === '/health') {
      return expressHandler.fetch(request, env, ctx)
    }

    if (!config.DATABASE_URL) {
      return new Response(JSON.stringify({ message: 'DATABASE_URL is not configured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    return runWithRequestDb(
      config.DATABASE_URL,
      () => expressHandler.fetch(request, env, ctx),
      (p) => ctx.waitUntil(p),
    )
  },

  async scheduled(_controller: unknown, env: WorkerEnv, ctx: WorkerCtx): Promise<void> {
    applyRuntimeEnv(env)
    if (!config.DATABASE_URL) {
      console.error('Skipping scheduled license alerts: DATABASE_URL is not configured')
      return
    }
    ctx.waitUntil(runWithRequestDb(config.DATABASE_URL, () => runLicenseAlerts()))
  },
}
