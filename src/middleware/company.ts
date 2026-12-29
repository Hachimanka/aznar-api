import type { NextFunction, Request, Response, Router } from 'express'
import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm'
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core'
import { db, type Exec } from '../db/index.js'
import {
  adjustments,
  announcements,
  applicants,
  cadets,
  crewAssignments,
  crewRotations,
  employeeRequests,
  employees,
  leaves,
  overtime,
  payrollPeriods,
  trainees,
  vessels,
} from '../db/schema.js'
import { isUuid, notFound } from '../lib/http.js'
import { companyOf, resolveCompany, type Company } from '../lib/company.js'

/**
 * APAY works inside one company at a time. Every request carries the company in the X-Company header; this
 * checks the account may open it and keeps it on `req.company`. Routes then only ever see that company's data.
 * The few paths that run before a company is chosen (who am I, which companies, the forced password change)
 * are exempt.
 */
export function requireCompany(exempt: string[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (exempt.some((e) => req.path === e || req.path.startsWith(`${e}/`))) return next()
    try {
      req.company = resolveCompany(req)
      next()
    } catch (err) {
      next(err)
    }
  }
}

/* --------------------------------- Query helpers --------------------------------- */

/** Ids of the company's employees, as a subquery for `inArray(...)`. */
export const companyEmployeeIds = (company: Company, q: Exec = db()) => q.select({ id: employees.id }).from(employees).where(eq(employees.company, company))

/** `column IN (the company's employees)` — for tables that hang off an employee. */
export const ofCompanyEmployees = (column: AnyPgColumn, company: Company) => inArray(column, companyEmployeeIds(company))

/** Company condition for announcements: the company's own and the ones for everyone. */
export const announcementVisibleTo = (company: Company) => or(isNull(announcements.company), eq(announcements.company, company))!

/** Every listed employee must belong to the company; otherwise it's "not found" (never reveal another company's people). */
export async function assertEmployeesIn(ids: string[], company: Company, q: Exec = db()) {
  const unique = [...new Set(ids)]
  if (!unique.length) return
  if (unique.some((id) => !isUuid(id))) throw notFound('Employee')
  const found = await q
    .select({ id: employees.id })
    .from(employees)
    .where(and(inArray(employees.id, unique), eq(employees.company, company)))
  if (found.length !== unique.length) throw notFound('Employee')
}

export async function assertVesselIn(id: string, company: Company, q: Exec = db()) {
  const [v] = await q
    .select({ id: vessels.id })
    .from(vessels)
    .where(and(eq(vessels.id, id), eq(vessels.company, company)))
  if (!v) throw notFound('Vessel')
}

/* ---------------------------------- Path guards ---------------------------------- */

async function exists(q: Exec, table: PgTable, where: SQL | undefined) {
  const rows = await q.select().from(table).where(where).limit(1)
  return rows.length > 0
}

type Check = (id: string, company: Company, q: Exec) => Promise<boolean>

const own =
  (table: PgTable & { id: AnyPgColumn; company: AnyPgColumn }): Check =>
  (id, company, q) =>
    exists(q, table, and(eq(table.id, id), eq(table.company, company)))

const viaEmployee =
  (table: PgTable & { id: AnyPgColumn; employeeId: AnyPgColumn }): Check =>
  (id, company, q) =>
    exists(q, table, and(eq(table.id, id), ofCompanyEmployees(table.employeeId, company)))

/** `/<resource>/:id/...` → which table, and how it belongs to a company */
const guards: [path: string, label: string, check: Check][] = [
  ['/employees/:id', 'Employee', own(employees)],
  ['/periods/:id', 'Payroll period', own(payrollPeriods)],
  ['/vessels/:id', 'Vessel', own(vessels)],
  ['/cadets/:id', 'Cadet', own(cadets)],
  ['/trainees/:id', 'Trainee', own(trainees)],
  ['/applicants/:id', 'Applicant', own(applicants)],
  ['/adjustments/:id', 'Adjustment', viaEmployee(adjustments)],
  ['/overtime/:id', 'Overtime request', viaEmployee(overtime)],
  ['/leaves/:id', 'Leave', viaEmployee(leaves)],
  ['/requests/:id', 'Request', viaEmployee(employeeRequests)],
  ['/crew/:id', 'Crew record', viaEmployee(crewAssignments)],
  [
    '/rotations/:id',
    'Crew change',
    (id, company, q) =>
      exists(q, crewRotations, and(eq(crewRotations.id, id), inArray(crewRotations.vesselId, q.select({ id: vessels.id }).from(vessels).where(eq(vessels.company, company))))),
  ],
  // Announcements for everyone can be read and commented on from any company; only the owner company edits its own
  ['/announcements/:id', 'Announcement', (id, company, q) => exists(q, announcements, and(eq(announcements.id, id), announcementVisibleTo(company)))],
]

/**
 * Put a guard in front of every route that addresses one record by id: a record of another company is "not found".
 * Ids that aren't UUIDs (e.g. /requests/decisions) pass through to the route, which validates them itself.
 */
export function guardCompanyRecords(router: Router) {
  for (const [path, label, check] of guards) {
    router.use(path, (req: Request, _res: Response, next: NextFunction) => {
      const id = req.params.id
      if (typeof id !== 'string' || !isUuid(id)) return next()
      check(id, companyOf(req), db())
        .then((ok) => (ok ? next() : next(notFound(label))))
        .catch(next)
    })
  }
}
