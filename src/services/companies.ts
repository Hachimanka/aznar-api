import { eq } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { settings } from '../db/schema.js'
import { badRequest, conflict, notFound } from '../lib/http.js'

export const companyThemes = ['blue', 'emerald', 'orange', 'violet', 'rose', 'teal', 'amber', 'indigo'] as const
export type CompanyTheme = (typeof companyThemes)[number]

export type CompanyConfig = {
  /** Short uppercase employer code (2–16 chars: A-Z, 0-9, -, _), e.g. ASC, EBASCO, TSTI */
  code: string
  /** Registered legal name, used on payslips & government reports */
  name: string
  /** Compact display name for sidebars and dropdowns */
  short: string
  /** Color theme key rendered by APAY */
  theme: CompanyTheme
  /** Inactive (archived) companies remain in history but cannot be opened for new work */
  active: boolean
}

export const DEFAULT_COMPANIES: CompanyConfig[] = [
  { code: 'ASC', name: 'Aznar Shipping Corp.', short: 'Aznar Shipping', theme: 'blue', active: true },
  { code: 'EBASCO', name: 'E.B. Aznar Shipping Corporation', short: 'E.B. Aznar Shipping', theme: 'emerald', active: true },
  { code: 'TSTI', name: 'Tabuelan Sea Transport, Inc.', short: 'Tabuelan Sea Transport', theme: 'orange', active: true },
]

const TTL_MS = 15_000
let loadedAt = 0
let cached: CompanyConfig[] = DEFAULT_COMPANIES.map((c) => ({ ...c }))

function normalizeTheme(t: unknown): CompanyTheme {
  return typeof t === 'string' && (companyThemes as readonly string[]).includes(t) ? (t as CompanyTheme) : 'blue'
}

function normalizeList(raw: unknown): CompanyConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_COMPANIES.map((c) => ({ ...c }))
  const seen = new Set<string>()
  const out: CompanyConfig[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<CompanyConfig>
    const code = typeof rec.code === 'string' ? rec.code.trim().toUpperCase() : ''
    if (!code || seen.has(code)) continue
    seen.add(code)
    const fallback = DEFAULT_COMPANIES.find((d) => d.code === code)
    const name = (typeof rec.name === 'string' && rec.name.trim()) || fallback?.name || code
    const short = (typeof rec.short === 'string' && rec.short.trim()) || fallback?.short || name
    out.push({
      code,
      name,
      short,
      theme: normalizeTheme(rec.theme ?? fallback?.theme),
      active: rec.active !== false,
    })
  }
  return out.length ? out : DEFAULT_COMPANIES.map((c) => ({ ...c }))
}

export async function loadCompanies(q: Exec = db(), force = false): Promise<CompanyConfig[]> {
  if (!force && Date.now() - loadedAt < TTL_MS) return cached
  const [row] = await q.select().from(settings).where(eq(settings.key, 'companies'))
  cached = normalizeList(row?.value)
  loadedAt = Date.now()
  return cached
}

export function getCompanies(): CompanyConfig[] {
  return cached
}

export function getActiveCompanies(): CompanyConfig[] {
  return cached.filter((c) => c.active)
}

export function getCompanyConfig(code: string): CompanyConfig | undefined {
  const upper = code.trim().toUpperCase()
  return cached.find((c) => c.code === upper)
}

async function persistCompanies(list: CompanyConfig[], q: Exec = db()) {
  await q.insert(settings).values({ key: 'companies', value: list }).onConflictDoUpdate({ target: settings.key, set: { value: list } })
  cached = list.map((c) => ({ ...c }))
  loadedAt = Date.now()
  return cached
}

export async function addCompany(
  input: { code: string; name: string; short?: string; theme?: CompanyTheme },
  q: Exec = db(),
): Promise<CompanyConfig> {
  const list = await loadCompanies(q, true)
  const code = input.code.trim().toUpperCase()
  if (!/^[A-Z0-9][A-Z0-9_-]{1,15}$/.test(code)) {
    throw badRequest('Company code must be 2–16 uppercase letters, numbers, dashes or underscores')
  }
  if (list.some((c) => c.code === code)) throw conflict(`Company ${code} already exists`)
  const name = input.name.trim()
  const short = (input.short?.trim() || name).slice(0, 40)
  const theme = normalizeTheme(input.theme ?? companyThemes[list.length % companyThemes.length])
  const created: CompanyConfig = { code, name, short, theme, active: true }
  await persistCompanies([...list, created], q)
  return created
}

export async function updateCompany(
  rawCode: string,
  patch: { name?: string; short?: string; theme?: CompanyTheme; active?: boolean },
  q: Exec = db(),
): Promise<CompanyConfig> {
  const list = await loadCompanies(q, true)
  const code = rawCode.trim().toUpperCase()
  const idx = list.findIndex((c) => c.code === code)
  if (idx < 0) throw notFound('Company')
  const current = list[idx]
  const nextActive = patch.active ?? current.active
  if (!nextActive && list.filter((c) => c.active && c.code !== code).length === 0) {
    throw badRequest('APAY needs at least one active company')
  }
  const updated: CompanyConfig = {
    ...current,
    name: patch.name !== undefined ? patch.name.trim() || current.name : current.name,
    short: patch.short !== undefined ? patch.short.trim() || current.short : current.short,
    theme: patch.theme !== undefined ? normalizeTheme(patch.theme) : current.theme,
    active: nextActive,
  }
  const next = list.map((c, i) => (i === idx ? updated : c))
  await persistCompanies(next, q)
  return updated
}

/** Tests: reset in-memory cache back to defaults */
export function resetCompaniesCache() {
  loadedAt = 0
  cached = DEFAULT_COMPANIES.map((c) => ({ ...c }))
}
