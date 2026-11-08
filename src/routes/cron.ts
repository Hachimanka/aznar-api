import { timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { config } from '../config.js'
import { forbidden, handler } from '../lib/http.js'
import { runLicenseAlerts } from '../services/shipping.js'

/**
 * Scheduled jobs, called by Vercel Cron (see vercel.json) with `Authorization: Bearer <CRON_SECRET>`.
 * Without CRON_SECRET set, every call is refused.
 */
export const cronRouter = Router()

cronRouter.use((req, _res, next) => {
  const sent = Buffer.from(req.headers.authorization ?? '')
  const want = Buffer.from(`Bearer ${config.CRON_SECRET ?? ''}`)
  if (!config.CRON_SECRET || sent.length !== want.length || !timingSafeEqual(sent, want)) return next(forbidden())
  next()
})

/** Daily: notify employees about licenses expiring in 60 / 30 days or expired */
cronRouter.get(
  '/license-alerts',
  handler(() => runLicenseAlerts()),
)
