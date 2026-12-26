import http from 'node:http'
import bcrypt from 'bcryptjs'
import { httpServerHandler } from 'cloudflare:node'
import { createApp } from './app.js'
import { applyRuntimeEnv, config } from './config.js'
import { runWithRequestDb } from './db/index.js'
import { checkEdgeAuthRateLimit, type EdgeRateLimitEnv } from './lib/edgeRateLimit.js'
import { runLicenseAlerts } from './services/shipping.js'

bcrypt.setRandomFallback((len) => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(len))))

const PORT = 8787
const app = createApp()
const server = http.createServer(app)
server.listen(PORT)

const expressHandler = httpServerHandler({ port: PORT })

type HyperdriveBinding = { connectionString: string }
type WorkerEnv = Record<string, unknown> &
  EdgeRateLimitEnv & {
    HYPERDRIVE?: HyperdriveBinding
  }
type WorkerCtx = { waitUntil: (promise: Promise<unknown>) => void }

function resolveDbUrl(env: WorkerEnv): string | undefined {
  return env.HYPERDRIVE?.connectionString ?? config.DATABASE_URL
}

/**
 * Cloudflare Workers production entry point for aznar-api.
 * - Enforces edge rate limiting on POST /auth/* via Cloudflare Rate Limiting bindings.
 * - Routes every HTTP request into the existing Express app via `cloudflare:node`.
 * - Gives each request its own request-scoped Postgres client via AsyncLocalStorage,
 *   connecting through Cloudflare Hyperdrive (TLS-encrypted + pooled to Supabase).
 * - Runs the daily license-alerts job natively via Cloudflare Cron Triggers (`wrangler.jsonc`).
 */
export default {
  async fetch(request: Request, env: WorkerEnv, ctx: WorkerCtx): Promise<Response> {
    applyRuntimeEnv(env)

    const url = new URL(request.url)
    if (url.pathname === '/health') {
      return expressHandler.fetch(request, env, ctx)
    }

    const rateLimited = await checkEdgeAuthRateLimit(request, env, config.corsOrigins)
    if (rateLimited) return rateLimited

    const dbUrl = resolveDbUrl(env)
    if (!dbUrl) {
      return new Response(JSON.stringify({ message: 'Database connection is not configured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    return runWithRequestDb(
      dbUrl,
      () => expressHandler.fetch(request, env, ctx),
      (p) => ctx.waitUntil(p),
    )
  },

  async scheduled(_controller: unknown, env: WorkerEnv, ctx: WorkerCtx): Promise<void> {
    applyRuntimeEnv(env)
    const dbUrl = resolveDbUrl(env)
    if (!dbUrl) {
      console.error('Skipping scheduled license alerts: database connection is not configured')
      return
    }
    ctx.waitUntil(runWithRequestDb(dbUrl, () => runLicenseAlerts()))
  },
}
