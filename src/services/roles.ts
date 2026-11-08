import { eq } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { settings } from '../db/schema.js'
import { defaultRoleMatrix, roleMatrix, setRoleMatrix, type RoleMatrix } from '../lib/permissions.js'

/**
 * The role → permissions matrix lives in settings ('roles'). It's cached for a few seconds per server instance
 * (serverless instances don't share memory), and refreshed right away on the instance that saved it.
 */
const TTL_MS = 15_000
let loadedAt = 0

export async function loadRoleMatrix(q: Exec = db(), force = false) {
  if (!force && Date.now() - loadedAt < TTL_MS) return roleMatrix()
  const [row] = await q.select().from(settings).where(eq(settings.key, 'roles'))
  setRoleMatrix({ ...defaultRoleMatrix, ...((row?.value as Partial<RoleMatrix>) ?? {}) })
  loadedAt = Date.now()
  return roleMatrix()
}

export async function saveRoleMatrix(m: RoleMatrix, q: Exec = db()) {
  await q.insert(settings).values({ key: 'roles', value: m }).onConflictDoUpdate({ target: settings.key, set: { value: m } })
  setRoleMatrix(m)
  loadedAt = Date.now()
  return roleMatrix()
}

/** Tests: forget the cache */
export const resetRoleCache = () => {
  loadedAt = 0
  setRoleMatrix(defaultRoleMatrix)
}
