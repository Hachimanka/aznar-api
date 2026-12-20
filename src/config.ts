import 'dotenv/config'
import { z } from 'zod'

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** Supabase pooler connection string (Transaction mode, port 6543). Empty = in-memory Postgres for local dev. */
  DATABASE_URL: z.string().optional(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('8h'),
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://localhost:5174'),
  PORT: z.coerce.number().default(4000),
  SEED_PASSWORD: z.string().min(8).default('Aznar@2026'),
  /** Where APAY runs — used to build "forgot password" links */
  APAY_URL: z.string().default('http://localhost:5174'),
  /** Where AZONE runs — payslip emails link here */
  AZONE_URL: z.string().default('http://localhost:5173'),
  /** Outgoing email (Gmail app password, Resend, company SMTP…). Unset = reset links are printed to the console in development. */
  SMTP_HOST: z.string().optional(),
  /** Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`; scheduled jobs refuse calls without it */
  CRON_SECRET: z.string().min(16).optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default('APAY <no-reply@aznar.com>'),
  /** AI inquiry in AZONE (Claude). Unset = the built-in keyword helper answers instead. */
  ANTHROPIC_API_KEY: z.string().optional(),
})

function parseEnv(raw: Record<string, string | undefined>, allowDevFallback: boolean) {
  const isProd = raw.NODE_ENV === 'production'
  const parsed = schema.safeParse({
    ...raw,
    // Tests, local in-memory dev, and Cloudflare Workers module-init (before fetch injects secrets)
    // may not have JWT_SECRET yet; applyRuntimeEnv() enforces real secrets on production requests.
    // Never against a real database: a deployment missing JWT_SECRET must fail to start, not run with a public secret
    JWT_SECRET: raw.JWT_SECRET ?? ((!isProd && !raw.DATABASE_URL) || allowDevFallback ? 'dev-only-secret-not-for-production-use-0000' : undefined),
  })

  if (!parsed.success) {
    console.error('Invalid environment configuration:', z.prettifyError(parsed.error))
    throw new Error('Invalid environment configuration')
  }

  return {
    ...parsed.data,
    corsOrigins: parsed.data.CORS_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  }
}

export type AppConfig = ReturnType<typeof parseEnv>

// On Cloudflare Workers, bindings/secrets may arrive on the fetch(req, env) handler rather than at top-level import.
const isWorkersRuntime = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers'
export const config: AppConfig = parseEnv(process.env, isWorkersRuntime)

/**
 * Sync Cloudflare Worker `env` bindings/secrets into `process.env` and `config` in place
 * before handling a request or cron trigger.
 */
export function applyRuntimeEnv(env: Record<string, unknown>) {
  const merged: Record<string, string | undefined> = { ...process.env }
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') {
      merged[k] = v
      process.env[k] = v
    }
  }
  Object.assign(config, parseEnv(merged, false))
}
