import { Router } from 'express'
import { z } from 'zod'
import { handler, isoDay, notFound, parse } from '../lib/http.js'
import { addDays, manilaDate } from '../lib/dates.js'
import { requirePermission } from '../middleware/auth.js'
import { reportCatalog, type ReportKey } from '../services/reports.js'
import { companyOf } from '../lib/company.js'

/** Phase 4 reports. Mounted under /apay; everything needs the reports.view permission. */
export const reportsRouter = Router()

reportsRouter.get(
  '/reports',
  requirePermission('reports.view'),
  handler(async () => Object.entries(reportCatalog).map(([key, r]) => ({ key, group: r.group, params: r.params }))),
)

reportsRouter.get(
  '/reports/:key',
  requirePermission('reports.view'),
  handler(async (req) => {
    const key = req.params.key as ReportKey
    const entry = reportCatalog[key]
    if (!entry) throw notFound('Report')
    const today = manilaDate()
    const p = parse(
      z.object({
        year: z
          .string()
          .regex(/^\d{4}$/, 'Use yyyy')
          .default(today.slice(0, 4)),
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use yyyy-MM')
          .default(today.slice(0, 7)),
        from: isoDay.default(addDays(today, -30)),
        to: isoDay.default(today),
      }),
      req.query,
    )
    return entry.run({ ...p, company: companyOf(req) })
  }),
)
