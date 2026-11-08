import { and, desc, eq, inArray } from 'drizzle-orm'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { employees, payrollLines, payrollPeriods, payslipEmails, users } from '../db/schema.js'
import { badRequest, conflict, notFound } from '../lib/http.js'
import { sendMail } from './mailer.js'
import { escapeHtml } from '../lib/html.js'

/**
 * Payslip emails (checklist #79). On release each employee gets an email with a link to the payslip in AZONE.
 * The email never contains amounts. Every attempt is logged in `payslip_emails`.
 * Runs after the release transaction commits, so a slow or failing mail server never blocks or undoes a release.
 */

const azoneLink = () => `${config.AZONE_URL.replace(/\/$/, '')}/app/payslips`

function payslipMail(name: string, label: string, payDate: string) {
  const link = azoneLink()
  return {
    subject: `Your payslip for ${label} is ready`,
    text: `Hi ${name},\n\nYour payslip for ${label} (pay date ${payDate}) has been released. Sign in to AZONE to view or download it:\n\n${link}\n\nFor your privacy this email doesn't include any amounts.\n\n— Aznar HR`,
    html: `<p>Hi ${escapeHtml(name)},</p><p>Your payslip for <b>${escapeHtml(label)}</b> (pay date ${escapeHtml(payDate)}) has been released. Sign in to AZONE to view or download it.</p><p><a href="${link}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#1557e0;color:#fff;text-decoration:none;font-weight:600">View my payslip</a></p><p style="color:#6b7a99;font-size:13px">For your privacy this email doesn't include any amounts.</p><p style="color:#6b7a99;font-size:13px">— Aznar HR</p>`,
  }
}

/** Email the payslips of a released payroll — to everyone on it, or just `employeeIds` (Resend). */
export async function sendPayslipEmails(periodId: string, opts: { employeeIds?: string[]; sentById?: string } = {}) {
  const [period] = await db().select().from(payrollPeriods).where(eq(payrollPeriods.id, periodId))
  if (!period) throw notFound('Payroll period')
  if (period.status !== 'released') throw conflict('Payslips can only be emailed once the payroll is released')

  const lines = await db()
    .select({ employeeId: payrollLines.employeeId, name: payrollLines.name })
    .from(payrollLines)
    .where(and(eq(payrollLines.periodId, periodId), opts.employeeIds ? inArray(payrollLines.employeeId, opts.employeeIds) : undefined))
  if (opts.employeeIds && !lines.length) throw badRequest('Those employees are not on this payroll')
  if (!lines.length) return { sent: 0, failed: 0, notConfigured: 0 }

  // The AZONE login email if the employee has an account, else the email on the 201 file
  const ids = lines.map((l) => l.employeeId)
  const [emps, accounts] = await Promise.all([
    db().select({ id: employees.id, email: employees.email, firstName: employees.firstName }).from(employees).where(inArray(employees.id, ids)),
    db().select({ employeeId: users.employeeId, email: users.email }).from(users).where(and(inArray(users.employeeId, ids), eq(users.active, true))),
  ])

  const counts = { sent: 0, failed: 0, notConfigured: 0 }
  for (const line of lines) {
    const emp = emps.find((e) => e.id === line.employeeId)
    const email = accounts.find((u) => u.employeeId === line.employeeId)?.email ?? emp?.email
    if (!email) continue
    let status: 'sent' | 'failed' | 'not_configured'
    let error: string | null = null
    try {
      status = await sendMail({ to: email, ...payslipMail(emp?.firstName ?? line.name, period.label, period.payDate) })
    } catch (e) {
      status = 'failed'
      error = (e instanceof Error ? e.message : String(e)).slice(0, 500)
    }
    counts[status === 'not_configured' ? 'notConfigured' : status]++
    await db().insert(payslipEmails).values({ periodId, employeeId: line.employeeId, email, status, error, sentById: opts.sentById ?? null })
  }
  return counts
}

/** The send log of a payroll, newest first. */
export async function payslipEmailLog(periodId: string) {
  const rows = await db()
    .select({
      id: payslipEmails.id,
      employeeId: payslipEmails.employeeId,
      email: payslipEmails.email,
      status: payslipEmails.status,
      error: payslipEmails.error,
      createdAt: payslipEmails.createdAt,
      firstName: employees.firstName,
      lastName: employees.lastName,
      sentBy: users.name,
    })
    .from(payslipEmails)
    .innerJoin(employees, eq(employees.id, payslipEmails.employeeId))
    .leftJoin(users, eq(users.id, payslipEmails.sentById))
    .where(eq(payslipEmails.periodId, periodId))
    .orderBy(desc(payslipEmails.createdAt))
    .limit(1000)
  return rows.map((r) => ({
    id: r.id,
    employeeId: r.employeeId,
    employeeName: `${r.firstName} ${r.lastName}`,
    email: r.email,
    status: r.status,
    error: r.error ?? undefined,
    sentAt: r.createdAt.toISOString(),
    /** Empty for the automatic email on release */
    sentBy: r.sentBy ?? undefined,
  }))
}
