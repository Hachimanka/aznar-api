import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { config } from './config.js'
import { authRouter } from './routes/auth.js'
import { passwordLinksRouter } from './routes/passwordLinks.js'
import { azoneRouter } from './routes/azone.js'
import { apayRouter } from './routes/apay.js'
import { cronRouter } from './routes/cron.js'
import { integrationsRouter } from './routes/integrations.js'
import { passwordResetsRouter } from './routes/passwordResets.js'
import { errorHandler, notFoundHandler } from './middleware/errors.js'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', 1) // behind Vercel's proxy — needed for correct client IPs in rate limiting

  app.use(helmet())
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Device-Key', 'X-Company'],
      maxAge: 600,
    }),
  )
  // Device pushes can carry a day's punches for the whole company; announcements can carry a compressed poster/background image
  app.use('/integrations', express.json({ limit: '1mb' }))
  app.use('/apay/announcements', express.json({ limit: '2mb' }))
  app.use(express.json({ limit: '100kb' }))

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'aznar-api' })
  })
  app.use('/cron', cronRouter) // scheduled jobs (Vercel Cron)
  app.use('/integrations', integrationsRouter) // biometric devices (device key, not a user session)
  app.use('/auth/apay', passwordLinksRouter) // APAY email reset links; everything else under /auth falls through
  app.use('/auth', authRouter)
  app.use('/azone', azoneRouter)
  app.use('/apay/password-resets', passwordResetsRouter) // before /apay so its own guard applies
  app.use('/apay', apayRouter)

  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
