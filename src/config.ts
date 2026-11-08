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

const parsed = schema.safeParse({
  ...process.env,
  // Tests and local in-memory dev may run without a .env file
  JWT_SECRET: process.env.JWT_SECRET ?? (process.env.NODE_ENV === 'production' ? undefined : 'dev-only-secret-not-for-production-use-0000'),
})

if (!parsed.success) {
  console.error('Invalid environment configuration:', z.prettifyError(parsed.error))
  throw new Error('Invalid environment configuration')
}

export const config = {
  ...parsed.data,
  corsOrigins: parsed.data.CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean),
}
