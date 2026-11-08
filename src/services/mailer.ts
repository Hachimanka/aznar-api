import nodemailer, { type Transporter } from 'nodemailer'
import { config } from '../config.js'

let transport: Transporter | null = null

export type Mail = { to: string; subject: string; text: string; html: string }

/** Whether real email can go out (SMTP_HOST is set) */
export const mailConfigured = () => !!config.SMTP_HOST

/**
 * Send an email through SMTP. Without SMTP_HOST (local development) the message is printed to the console
 * instead, so flows like "forgot password" can be tested; in production it is never printed, since it may hold a secret link.
 * Returns `not_configured` when nothing was actually sent; throws when the SMTP server refuses it.
 */
export async function sendMail(mail: Mail): Promise<'sent' | 'not_configured'> {
  if (!config.SMTP_HOST) {
    if (config.NODE_ENV === 'production') {
      console.warn(`[mail] SMTP_HOST is not set — could not send "${mail.subject}" to ${mail.to}`)
      return 'not_configured'
    }
    if (config.NODE_ENV !== 'test') console.info(`\n[mail] (SMTP not configured — printing instead)\nTo: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`)
    return 'not_configured'
  }
  transport ??= nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465,
    auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS } : undefined,
  })
  await transport.sendMail({ from: config.MAIL_FROM, ...mail })
  return 'sent'
}
