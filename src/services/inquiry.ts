import Anthropic from '@anthropic-ai/sdk'
import { and, asc, desc, eq, gte, inArray } from 'drizzle-orm'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { employeeRequests, employees, holidays, payrollLines, payrollPeriods } from '../db/schema.js'
import { addDays, manilaDate } from '../lib/dates.js'
import { employeeDays } from './attendance.js'
import { leaveBalancesFor } from './leaveBalances.js'
import { loansOf } from './loans.js'

/**
 * AI inquiry (checklist #81): an employee asks a question in AZONE ("How many vacation leaves do I have left?",
 * "Why is my net pay lower this cut-off?") and gets an answer grounded only in their own records.
 *
 * With ANTHROPIC_API_KEY set, Claude writes the answer from a snapshot of the employee's data. Without it (or if the
 * call fails), a built-in keyword helper answers the common questions from the same snapshot, so the feature always works.
 */

export const INQUIRY_MODEL = 'claude-opus-5-5'

export type InquiryTurn = { role: 'user' | 'assistant'; content: string }
export type InquiryAnswer = { answer: string; source: 'ai' | 'builtin'; suggestions: string[] }

const SUGGESTIONS = [
  'How many leave credits do I have left?',
  'Explain my latest payslip',
  'What is my loan balance?',
  'Was I late or absent this cut-off?',
  'When is the next holiday?',
]

/** Everything the assistant may use: only the signed-in employee's own records, nothing about anyone else. */
export async function inquiryContext(employeeId: string) {
  const today = manilaDate()
  const [e] = await db().select().from(employees).where(eq(employees.id, employeeId))
  const [balances, loans, slips, days, pending, upcoming] = await Promise.all([
    leaveBalancesFor([employeeId]).then((m) => m.get(employeeId) ?? []),
    loansOf(employeeId),
    db()
      .select({ line: payrollLines, period: payrollPeriods })
      .from(payrollLines)
      .innerJoin(payrollPeriods, eq(payrollLines.periodId, payrollPeriods.id))
      .where(and(eq(payrollLines.employeeId, employeeId), eq(payrollPeriods.status, 'released')))
      .orderBy(desc(payrollPeriods.endDate))
      .limit(2),
    employeeDays(employeeId, addDays(today, -20), today),
    db()
      .select({ title: employeeRequests.title, status: employeeRequests.status, filed: employeeRequests.createdAt })
      .from(employeeRequests)
      .where(and(eq(employeeRequests.employeeId, employeeId), inArray(employeeRequests.status, ['pending'])))
      .limit(10),
    db().select().from(holidays).where(gte(holidays.date, today)).orderBy(asc(holidays.date)).limit(3),
  ])
  const peso = (v: string | number) => `₱${Number(v).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  return {
    today,
    employee: e ? { name: `${e.firstName} ${e.lastName}`, position: e.position, department: e.department, hireDate: e.hireDate, employmentType: e.employmentType } : null,
    leaveBalances: balances.map((b) => ({ type: b.label, total: b.total, used: b.used, converted: b.converted, available: b.available })),
    payslips: slips.map(({ line: l, period: p }) => ({
      period: p.label,
      payDate: p.payDate,
      basicPay: peso(l.basicPay),
      overtimePay: peso(l.overtimePay),
      holidayPay: peso(l.holidayPay),
      nightDiffPay: peso(l.nightDiffPay),
      allowances: peso(l.allowances),
      oneTimeEarnings: (l.extraItems ?? []).map((x) => `${x.label} ${peso(x.amount)}`),
      absencesDeduction: peso(l.absencesDeduction),
      lateUndertimeDeduction: peso(l.lateDeduction),
      grossPay: peso(l.grossPay),
      sss: peso(l.sss),
      philhealth: peso(l.philhealth),
      pagibig: peso(l.pagibig),
      withholdingTax: peso(l.withholdingTax),
      otherDeductions: l.deductionItems.map((d) => `${d.label} ${peso(d.amount)}`),
      totalDeductions: peso(l.totalDeductions),
      netPay: peso(l.netPay),
    })),
    loans: loans
      .filter((l) => l.active)
      .map((l) => ({ name: l.name, type: l.typeLabel, principal: l.principal ? peso(l.principal) : null, perPayroll: peso(l.amortization), balance: l.balance ? peso(l.balance) : null, totalPaid: peso(l.totalPaid) })),
    last3WeeksAttendance: days
      .filter((d) => d.status !== 'rest')
      .map((d) => ({ date: d.date, status: d.status, hoursWorked: d.hoursWorked })),
    pendingRequests: pending.map((r) => ({ title: r.title, filed: r.filed.toISOString().slice(0, 10) })),
    upcomingHolidays: upcoming.map((h) => ({ date: h.date, name: h.name, type: h.type })),
  }
}

type Context = Awaited<ReturnType<typeof inquiryContext>>

// Stable across requests (and employees) so it can be cached; the employee's data goes in the user turn.
const SYSTEM = `You are the AZONE HR assistant of Aznar Shipping Corp., a Philippine shipping company. You answer one employee's questions about their own leave credits, payslips, loans, attendance, requests and company holidays.

Rules:
- Use only the employee records given in <employee_records>. If the answer isn't there, say so plainly and suggest they file a request in AZONE or ask HR. Never guess figures.
- You only know this employee's data. Don't speculate about other employees, salaries in general, or company decisions.
- For general Philippine labor/payroll questions (13th month, SSS, PhilHealth, Pag-IBIG, withholding tax, holiday pay rules) you may explain briefly, noting that HR has the final word.
- You can't change anything. For corrections (wrong time record, missing pay, leave application), point them to the matching AZONE filing: Leave, DTR discrepancy, No DTR, Undertime, Official business, Overtime, or a general request.
- Answer in the language the employee writes in (English, Filipino/Taglish or Cebuano are all fine). Keep it short: a few sentences or a small list, amounts in pesos as given.`

let client: Anthropic | null | undefined
function claude() {
  if (client === undefined) client = config.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, timeout: 60_000, maxRetries: 1 }) : null
  return client
}

export const inquiryAiEnabled = () => !!config.ANTHROPIC_API_KEY

export async function answerInquiry(employeeId: string, question: string, history: InquiryTurn[] = []): Promise<InquiryAnswer> {
  const ctx = await inquiryContext(employeeId)
  const ai = claude()
  if (ai) {
    try {
      const response = await ai.beta.messages.create({
        model: INQUIRY_MODEL,
        max_tokens: 4000,
        // Short HR Q&A: low effort keeps answers quick and cheap
        output_config: { effort: 'low' },
        // If a safety classifier declines, the API retries on its recommended fallback model
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: [
          ...history.slice(-6).map((t) => ({ role: t.role, content: t.content })),
          { role: 'user', content: `<employee_records>\n${JSON.stringify(ctx)}\n</employee_records>\n\n${question}` },
        ],
      })
      if (response.stop_reason !== 'refusal') {
        const text = response.content
          .flatMap((b) => (b.type === 'text' ? [b.text] : []))
          .join('')
          .trim()
        if (text) return { answer: text, source: 'ai', suggestions: SUGGESTIONS }
      }
    } catch (err) {
      // Rate limits, outages, a bad key… fall back to the built-in helper rather than failing the employee
      if (err instanceof Anthropic.APIError) console.warn(`AI inquiry: Claude API error ${err.status ?? ''} — using the built-in helper`)
      else console.warn('AI inquiry: Claude call failed — using the built-in helper', err)
    }
  }
  return { answer: builtinAnswer(question, ctx), source: 'builtin', suggestions: SUGGESTIONS }
}

/** Keyword answers for the most common questions, from the same snapshot. */
export function builtinAnswer(question: string, ctx: Context): string {
  const q = question.toLowerCase()
  const has = (...words: string[]) => words.some((w) => q.includes(w))

  if (has('leave', 'credit', 'bakasyon', 'vacation', 'sick', 'vl', 'sl', 'liban')) {
    if (!ctx.leaveBalances.length) return 'I couldn’t find your leave credits. Please ask HR.'
    return ['Your leave credits this year:', ...ctx.leaveBalances.map((b) => `• ${b.type}: ${b.available} of ${b.total} day(s) left (${b.used} used${b.converted ? `, ${b.converted} converted to cash` : ''})`)].join('\n')
  }
  if (has('loan', 'utang', 'balance', 'sss loan', 'pag-ibig loan', 'cash advance')) {
    if (!ctx.loans.length) return 'You have no active loans on record.'
    return ['Your active loans:', ...ctx.loans.map((l) => `• ${l.name} (${l.type}): ${l.perPayroll} per payroll${l.balance ? `, ${l.balance} remaining` : ''}, ${l.totalPaid} paid so far`)].join('\n')
  }
  if (has('payslip', 'sweldo', 'salary', 'net pay', 'pay', 'deduction', 'tax', 'kaltas', 'sahod')) {
    const p = ctx.payslips[0]
    if (!p) return 'No released payslip yet. Payslips appear in AZONE once HR releases the payroll.'
    const prev = ctx.payslips[1]
    return [
      `Your latest payslip (${p.period}, paid ${p.payDate}):`,
      `• Gross pay ${p.grossPay} (basic ${p.basicPay}, overtime ${p.overtimePay}, holiday ${p.holidayPay}, night diff ${p.nightDiffPay}, allowances ${p.allowances})`,
      ...(p.oneTimeEarnings.length ? [`• One-time earnings: ${p.oneTimeEarnings.join(', ')}`] : []),
      `• Less absences ${p.absencesDeduction} and late/undertime ${p.lateUndertimeDeduction}`,
      `• Deductions ${p.totalDeductions}: SSS ${p.sss}, PhilHealth ${p.philhealth}, Pag-IBIG ${p.pagibig}, tax ${p.withholdingTax}${p.otherDeductions.length ? `, ${p.otherDeductions.join(', ')}` : ''}`,
      `• Net pay ${p.netPay}${prev ? ` (previous cut-off: ${prev.netPay})` : ''}`,
    ].join('\n')
  }
  if (has('late', 'absent', 'attendance', 'dtr', 'tardy', 'undertime', 'na-late')) {
    const late = ctx.last3WeeksAttendance.filter((d) => d.status === 'late')
    const absent = ctx.last3WeeksAttendance.filter((d) => d.status === 'absent')
    if (!late.length && !absent.length) return 'No lates or absences in the last three weeks. 👍'
    return [
      'In the last three weeks:',
      ...(late.length ? [`• Late on ${late.map((d) => d.date).join(', ')}`] : []),
      ...(absent.length ? [`• Absent on ${absent.map((d) => d.date).join(', ')}`] : []),
      'If a record is wrong, file a DTR discrepancy or No DTR request in AZONE.',
    ].join('\n')
  }
  if (has('holiday', 'piyesta', 'day off')) {
    if (!ctx.upcomingHolidays.length) return 'No upcoming holidays are in the calendar yet.'
    return ['Upcoming holidays:', ...ctx.upcomingHolidays.map((h) => `• ${h.date}: ${h.name} (${h.type === 'regular' ? 'regular' : 'special'} holiday)`)].join('\n')
  }
  if (has('request', 'pending', 'status', 'filed')) {
    if (!ctx.pendingRequests.length) return 'You have no pending requests.'
    return ['Still waiting for HR:', ...ctx.pendingRequests.map((r) => `• ${r.title} (filed ${r.filed})`)].join('\n')
  }
  return 'I can help with your leave credits, payslips, loans, attendance, pending requests and holidays. For anything else, please file a request in AZONE or ask HR.'
}
