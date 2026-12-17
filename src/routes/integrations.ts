import { Router } from 'express'
import { rateLimit } from '../lib/rateLimit.js'
import { z } from 'zod'
import { HttpError, handler, parse } from '../lib/http.js'
import { deviceForKey, ingestPunches } from '../services/platform.js'

/**
 * Machine-to-machine integrations (checklist #84). Biometric devices — or the vendor's sync software — push punches here
 * with the device key HR got when registering it in APAY (Settings → Biometric devices):
 *
 *   POST /integrations/biometrics/punches
 *   Authorization: Bearer azb_…            (or X-Device-Key: azb_…)
 *   { "punches": [ { "employeeNo": "AZ-0001", "at": "2026-11-09T08:02:11+08:00", "kind": "timeIn" } ] }
 *
 * `kind` is optional (timeIn | breakOut | breakIn | timeOut); without it the day's punches are ordered by time.
 * Sending the same punches again is harmless.
 */
export const integrationsRouter = Router()

const limiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false })

const punchesSchema = z.object({
  punches: z
    .array(
      z.object({
        employeeNo: z.string().trim().min(1).max(30),
        at: z.iso.datetime({ offset: true }),
        kind: z.enum(['timeIn', 'breakOut', 'breakIn', 'timeOut']).optional(),
      }),
    )
    .min(1)
    .max(2000),
})

integrationsRouter.post(
  '/biometrics/punches',
  limiter,
  handler(async (req) => {
    const header = req.headers.authorization
    const key = (header?.startsWith('Bearer ') ? header.slice(7) : req.get('x-device-key')) ?? ''
    const device = await deviceForKey(key.trim())
    if (!device) throw new HttpError(401, 'Unknown or disabled device key')
    const { punches } = parse(punchesSchema, req.body)
    return ingestPunches(
      device.id,
      punches.map((p) => ({ employeeNo: p.employeeNo, at: new Date(p.at), kind: p.kind })),
    )
  }),
)
