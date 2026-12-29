import type { Request } from 'express'
import { companies, type Company } from '../db/schema.js'
import { HttpError, forbidden } from './http.js'
import { companyPermissionOf, permissionsOf, type Role } from './permissions.js'
import { getActiveCompanies, getCompanyConfig } from '../services/companies.js'

export { companies, type Company }

/** Look up the legal name of any configured company (falls back to its code). */
export const companyNameOf = (code: string) => getCompanyConfig(code)?.name ?? code

/** Dynamic proxy so existing `companyNames[code]` lookups stay live as new companies are added. */
export const companyNames: Record<string, string> = new Proxy(
  {},
  {
    get: (_target, prop) => (typeof prop === 'string' ? companyNameOf(prop) : undefined),
  },
)

/** True when `v` matches an active company currently configured in APAY. */
export const isCompany = (v: unknown): v is Company => {
  if (typeof v !== 'string') return false
  const cfg = getCompanyConfig(v)
  return Boolean(cfg?.active)
}

/** Active companies this role may open, in display order. */
export function companiesOf(role: Role | undefined): Company[] {
  const granted = permissionsOf(role)
  return getActiveCompanies()
    .map((c) => c.code)
    .filter((code) => granted.includes(companyPermissionOf(code)))
}

declare module 'express-serve-static-core' {
  interface Request {
    /** The company APAY is working in for this request (X-Company header), checked against the account's access */
    company?: Company
  }
}

/** Read and check the X-Company header. Throws when it's missing, unknown or not granted to the account's role. */
export function resolveCompany(req: Request): Company {
  const raw = req.get('x-company')?.trim().toUpperCase()
  if (!raw) throw new HttpError(428, 'Choose a company first')
  const cfg = getCompanyConfig(raw)
  if (!cfg) throw new HttpError(400, `Unknown company ${raw}`)
  if (!cfg.active) throw forbidden(`${cfg.name} is archived and cannot be opened`)
  if (!companiesOf(req.auth?.role).includes(raw)) throw forbidden(`You don’t have access to ${cfg.name}`)
  return raw
}

/** The company of the current APAY request (set by the company middleware). */
export function companyOf(req: Request): Company {
  if (!req.company) throw new HttpError(428, 'Choose a company first')
  return req.company
}
