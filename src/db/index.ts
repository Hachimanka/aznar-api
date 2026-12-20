import { AsyncLocalStorage } from 'node:async_hooks'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { fileURLToPath } from 'node:url'
import * as schema from './schema.js'

export type Db = PostgresJsDatabase<typeof schema>
/** A database or an open transaction — services accept either. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
export type Exec = Db | Tx

/** Lazily resolved so Cloudflare Workers bundling never evaluates `fileURLToPath` at runtime. */
export function getMigrationsFolder() {
  return fileURLToPath(new URL('../../drizzle', import.meta.url))
}

/**
 * Per-request DB context for Cloudflare Workers (where TCP sockets cannot be shared across requests).
 * On Node / Vercel / Vitest this store is empty and `db()` falls back to the warm global pool below.
 */
const requestDb = new AsyncLocalStorage<Db>()

/**
 * Serverless functions on Node/Vercel reuse one warm pool on globalThis.
 */
type State = { db: Db | null; close: (() => Promise<void>) | null }
const g = globalThis as typeof globalThis & { __aznarDb?: State }
const state: State = (g.__aznarDb ??= { db: null, close: null })

export function db(): Db {
  const scoped = requestDb.getStore()
  if (scoped) return scoped
  if (!state.db) throw new Error('Database not connected')
  return state.db
}

/**
 * Connect to Supabase Postgres. Use the pooler URL (port 6543, "Transaction" mode) for the API on Vercel.
 * Prepared statements are disabled because the transaction pooler doesn't support them.
 */
/**
 * Always encrypt the connection to a remote database (Supabase accepts plain-text connections, which would send
 * payroll data and password hashes unencrypted between the API and the database). Local databases and URLs that
 * set their own `sslmode` are left alone.
 */
export function sslFor(url: string): false | 'require' | undefined {
  try {
    const u = new URL(url)
    if (u.searchParams.has('sslmode')) return undefined
    return ['localhost', '127.0.0.1', '::1'].includes(u.hostname) ? false : 'require'
  } catch {
    return 'require'
  }
}

export function connectDb(url: string) {
  if (state.db) return state.db
  // fetch_types: false prevents postgres-js from deadlocking Supavisor's transaction pooler under concurrent queries
  const client = postgres(url, {
    ssl: sslFor(url),
    prepare: false,
    fetch_types: false,
    max: 10,
    idle_timeout: 20,
    max_lifetime: 60 * 5,
    keep_alive: 30,
    connect_timeout: 10,
  })
  state.db = drizzle(client, { schema })
  state.close = () => client.end({ timeout: 5 })
  return state.db
}

/**
 * Cloudflare Workers request-scoped Postgres connection.
 * Creates a fresh lightweight client bound to the current request's AsyncLocalStorage
 * and schedules clean teardown via `waitUntil` so sockets are never reused across isolates/requests.
 */
export async function runWithRequestDb<T>(url: string, fn: () => Promise<T>, waitUntil?: (p: Promise<unknown>) => void): Promise<T> {
  // No forced TLS here: the Workers runtime rejects Supabase's privately-signed pooler certificate.
  // Encrypt this hop with Cloudflare Hyperdrive instead (it verifies the database's TLS on our behalf).
  const client = postgres(url, {
    prepare: false,
    fetch_types: false,
    max: 3,
    idle_timeout: 5,
    connect_timeout: 10,
  })
  const scopedDb = drizzle(client, { schema })
  try {
    return await requestDb.run(scopedDb, fn)
  } finally {
    const closing = client.end({ timeout: 3 }).catch(() => {})
    if (waitUntil) waitUntil(closing)
    else await closing
  }
}

/** In-process Postgres (PGlite) for local dev and tests — no Supabase needed. Runs migrations. */
export async function connectMemoryDb() {
  const [{ PGlite }, { drizzle: drizzlePglite }, { migrate }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('drizzle-orm/pglite'),
    import('drizzle-orm/pglite/migrator'),
  ])
  const client = new PGlite()
  const memDb = drizzlePglite(client, { schema })
  await migrate(memDb, { migrationsFolder: getMigrationsFolder() })
  // Same query API as the postgres-js driver
  state.db = memDb as unknown as Db
  state.close = () => client.close()
  return state.db
}

export async function disconnectDb() {
  await state.close?.()
  state.db = null
  state.close = null
}

export { schema }
