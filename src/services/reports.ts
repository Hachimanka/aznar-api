import { Decimal } from 'decimal.js'
import { and, eq, gte, inArray, lte } from 'drizzle-orm'
import { db } from '../db/index.js'
import { adjustments, cadets, crewAssignments, employeeAvatars, employees, leaves, overtime, payrollLines, payrollPeriods, vessels, type Company, type LineItem } from '../db/schema.js'
import { currentCrew, licenses, stintDays } from './shipping.js'
import { addDays, manilaDate } from '../lib/dates.js'
import { badRequest } from '../lib/http.js'
import { money } from '../lib/money.js'
import { annualIncomeTax, sssMsc } from '../lib/payroll.js'
import { periodAttendance } from './attendance.js'
import { leaveBalancesFor } from './leaveBalances.js'
import { yearToDate } from './yearToDate.js'
import { getCompanyProfile } from './core.js'

/**
 * Phase 4 reports (checklist #52–70). Every report has the same shape so APAY can show any of them as a table and
 * export it to CSV. Parameters: `year` (yyyy), `month` (yyyy-MM), `from`/`to` (yyyy-MM-dd).
 */

export type ColumnType = 'text' | 'number' | 'money' | 'date' | 'percent'
export type Column = { key: string; label: string; type?: ColumnType }
export type Cell = string | number | null
export type Report = {
  key: string
  title: string
  description: string
  columns: Column[]
  rows: Record<string, Cell>[]
  /** Totals row (same keys as the columns) */
  totals?: Record<string, Cell>
  notes?: string[]
}
export type ReportParams = { year: string; month: string; from: string; to: string; company: Company }

type Emp = typeof employees.$inferSelect
const fullName = (e: Pick<Emp, 'firstName' | 'lastName'>) => `${e.firstName} ${e.lastName}`
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0)
const sumBy = (rows: Record<string, Cell>[], key: string) => money(rows.reduce((s, r) => s.plus(String(r[key] ?? 0)), new Decimal(0)))

/** Whole years between two dates */
export function yearsBetween(from: string, to: string) {
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  return ty - fy - (tm < fm || (tm === fm && td < fd) ? 1 : 0)
}

/** Years of service with one decimal, e.g. 3.4 */
export function tenureYears(hire: string, asOf: string) {
  return Math.max(0, Math.round(((Date.parse(asOf) - Date.parse(hire)) / (365.25 * 864e5)) * 10) / 10)
}

const ageBand = (birthday: string | null, asOf: string) => {
  if (!birthday) return 'Not set'
  const age = yearsBetween(birthday, asOf)
  if (age < 25) return 'Under 25'
  if (age < 35) return '25–34'
  if (age < 45) return '35–44'
  if (age < 55) return '45–54'
  return '55 and over'
}

const tenureBand = (years: number) => (years < 1 ? 'Under 1 year' : years < 3 ? '1–2 years' : years < 5 ? '3–4 years' : years < 10 ? '5–9 years' : '10+ years')

/** Was employed on `day` (hired by then and not yet separated) */
const employedOn = (e: Emp, day: string) => e.hireDate <= day && (!e.separationDate || e.separationDate >= day) && !(e.status === 'resigned' && !e.separationDate)

/* ----------------------------------- Workforce ----------------------------------- */

async function demographics(p: ReportParams): Promise<Report> {
  const asOf = manilaDate()
  const staff = (await db().select().from(employees).where(eq(employees.company, p.company))).filter((e) => e.status !== 'resigned')
  const dims: [string, (e: Emp) => string][] = [
    ['Department', (e) => e.department || 'Not set'],
    ['Gender', (e) => (e.gender ? e.gender[0].toUpperCase() + e.gender.slice(1) : 'Not set')],
    ['Civil status', (e) => (e.civilStatus ? e.civilStatus[0].toUpperCase() + e.civilStatus.slice(1) : 'Not set')],
    ['Employment type', (e) => e.employmentType],
    ['Pay basis', (e) => (e.payBasis === 'daily' ? 'Daily-paid' : 'Monthly-paid')],
    ['Level', (e) => e.level || 'Not set'],
    ['Age', (e) => ageBand(e.birthday, asOf)],
  ]
  const rows: Record<string, Cell>[] = []
  for (const [dimension, of] of dims) {
    const counts = new Map<string, number>()
    for (const e of staff) counts.set(of(e), (counts.get(of(e)) ?? 0) + 1)
    for (const [value, count] of [...counts].sort((a, b) => b[1] - a[1])) rows.push({ dimension, value, count, percent: pct(count, staff.length) })
  }

  return {
    key: 'demographics',
    title: 'Manpower demographics',
    description: `Active employees (${staff.length}) by department, gender, civil status, employment type, pay basis, level and age.`,
    columns: [
      { key: 'dimension', label: 'Grouped by' },
      { key: 'value', label: 'Group' },
      { key: 'count', label: 'Employees', type: 'number' },
      { key: 'percent', label: 'Share', type: 'percent' },
    ],
    rows,
  }
}

async function orgChart(p: ReportParams): Promise<Report> {
  const joined = await db()
    .select({ e: employees, avatarAt: employeeAvatars.updatedAt })
    .from(employees)
    .leftJoin(employeeAvatars, eq(employeeAvatars.employeeId, employees.id))
    .where(eq(employees.company, p.company))
  const staff = joined.filter(({ e }) => e.status !== 'resigned')
  const byName = new Map(staff.map(({ e }) => [fullName(e).toLowerCase(), e]))
  const rows = staff
    .map(({ e, avatarAt }) => {
      const matched = e.manager ? byName.get(e.manager.trim().toLowerCase()) : undefined
      const isSelf = matched?.id === e.id
      const boss = isSelf ? undefined : matched
      return {
        id: e.id,
        employeeNo: e.employeeNo,
        name: fullName(e),
        position: e.position,
        department: e.department,
        level: e.level,
        status: e.status,
        employmentType: e.employmentType,
        email: e.email,
        phone: e.phone,
        avatarVersion: avatarAt ? avatarAt.toISOString() : null,
        manager: boss ? fullName(boss) : isSelf ? '' : e.manager || '',
        managerId: boss?.id ?? null,
        reports: staff.filter(({ e: x }) => x.id !== e.id && x.manager && x.manager.trim().toLowerCase() === fullName(e).toLowerCase()).length,
      }
    })
    .sort((a, b) => a.department.localeCompare(b.department) || b.reports - a.reports || a.name.localeCompare(b.name))
  return {
    key: 'org-chart',
    title: 'Organizational chart',
    description: 'Who reports to whom, from each employee’s “Reports to” field, grouped by department.',
    columns: [
      { key: 'department', label: 'Department' },
      { key: 'name', label: 'Employee' },
      { key: 'position', label: 'Position' },
      { key: 'manager', label: 'Reports to' },
      { key: 'reports', label: 'Direct reports', type: 'number' },
    ],
    rows,
    notes: ['A “Reports to” name that doesn’t match an employee is shown as typed and isn’t linked in the chart.'],
  }
}

async function attrition(p: ReportParams): Promise<Report> {
  const staff = await db().select().from(employees).where(eq(employees.company, p.company))
  const rows: Record<string, Cell>[] = []
  let hiresTotal = 0
  let sepTotal = 0
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, '0')
    const start = `${p.year}-${mm}-01`
    const end = addDays(m === 12 ? `${Number(p.year) + 1}-01-01` : `${p.year}-${String(m + 1).padStart(2, '0')}-01`, -1)
    if (start > manilaDate()) break
    const startCount = staff.filter((e) => employedOn(e, start)).length
    const hired = staff.filter((e) => e.hireDate >= start && e.hireDate <= end)
    const separated = staff.filter((e) => e.separationDate && e.separationDate >= start && e.separationDate <= end)
    const hires = hired.length
    const seps = separated.length
    const endCount = staff.filter((e) => employedOn(e, end) && !(e.separationDate && e.separationDate <= end)).length
    hiresTotal += hires
    sepTotal += seps
    rows.push({
      month: `${p.year}-${mm}`,
      start: startCount,
      hires,
      separations: seps,
      end: endCount,
      rate: pct(seps, (startCount + endCount) / 2),
      hiredNames: hired.map(fullName).join(', '),
      separatedNames: separated.map(fullName).join(', '),
    })
  }
  const avg = rows.length ? rows.reduce((s, r) => s + (Number(r.start) + Number(r.end)) / 2, 0) / rows.length : 0
  return {
    key: 'attrition',
    title: 'Attrition rate',
    description: `Hires and separations per month in ${p.year}. Monthly rate = separations ÷ average headcount.`,
    columns: [
      { key: 'month', label: 'Month' },
      { key: 'start', label: 'Headcount at start', type: 'number' },
      { key: 'hires', label: 'Hires', type: 'number' },
      { key: 'separations', label: 'Separations', type: 'number' },
      { key: 'end', label: 'Headcount at end', type: 'number' },
      { key: 'rate', label: 'Attrition', type: 'percent' },
    ],
    rows,
    totals: { month: 'Year to date', hires: hiresTotal, separations: sepTotal, rate: pct(sepTotal, avg) },
    notes: ['Separations count employees with a last day of work (set when their final pay is started). Older resignations without a date aren’t counted.'],
  }
}

async function employeeProfile(p: ReportParams): Promise<Report> {
  const asOf = manilaDate()
  const joined = await db()
    .select({ e: employees, avatarAt: employeeAvatars.updatedAt })
    .from(employees)
    .leftJoin(employeeAvatars, eq(employeeAvatars.employeeId, employees.id))
    .where(eq(employees.company, p.company))
  return {
    key: 'employee-profile',
    title: 'Employee profile',
    description: 'The master list: personal, employment and government details of every employee.',
    columns: [
      { key: 'employeeNo', label: 'Employee No' },
      { key: 'name', label: 'Name' },
      { key: 'gender', label: 'Gender' },
      { key: 'civilStatus', label: 'Civil status' },
      { key: 'birthday', label: 'Birthday', type: 'date' },
      { key: 'age', label: 'Age', type: 'number' },
      { key: 'department', label: 'Department' },
      { key: 'position', label: 'Position' },
      { key: 'level', label: 'Level' },
      { key: 'employmentType', label: 'Type' },
      { key: 'status', label: 'Status' },
      { key: 'hireDate', label: 'Hired', type: 'date' },
      { key: 'tenure', label: 'Years of service', type: 'number' },
      { key: 'monthlyBasic', label: 'Monthly basic', type: 'money' },
      { key: 'email', label: 'Email' },
      { key: 'phone', label: 'Phone' },
      { key: 'address', label: 'Present address' },
      { key: 'tin', label: 'TIN' },
      { key: 'sss', label: 'SSS' },
      { key: 'philhealth', label: 'PhilHealth' },
      { key: 'pagibig', label: 'Pag-IBIG' },
    ],
    rows: joined
      .map(({ e, avatarAt }) => ({
        id: e.id,
        displayName: fullName(e),
        avatarVersion: avatarAt ? avatarAt.toISOString() : null,
        employeeNo: e.employeeNo,
        name: `${e.lastName}, ${e.firstName}${e.middleName ? ` ${e.middleName}` : ''}`,
        gender: e.gender,
        civilStatus: e.civilStatus,
        birthday: e.birthday,
        age: e.birthday ? yearsBetween(e.birthday, asOf) : null,
        department: e.department,
        position: e.position,
        level: e.level,
        employmentType: e.employmentType,
        status: e.status,
        hireDate: e.hireDate,
        tenure: tenureYears(e.hireDate, e.separationDate ?? asOf),
        monthlyBasic: money(e.monthlyBasic),
        email: e.email,
        phone: e.phone,
        address: e.address,
        tin: e.tin,
        sss: e.sss,
        philhealth: e.philhealth,
        pagibig: e.pagibig,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

async function tenure(p: ReportParams): Promise<Report> {
  const asOf = manilaDate()
  const joined = await db()
    .select({ e: employees, avatarAt: employeeAvatars.updatedAt })
    .from(employees)
    .leftJoin(employeeAvatars, eq(employeeAvatars.employeeId, employees.id))
    .where(eq(employees.company, p.company))
  const staff = joined.filter(({ e }) => e.status !== 'resigned')
  const rows = staff
    .map(({ e, avatarAt }) => {
      const years = tenureYears(e.hireDate, asOf)
      return {
        id: e.id,
        employeeNo: e.employeeNo,
        avatarVersion: avatarAt ? avatarAt.toISOString() : null,
        employmentType: e.employmentType,
        status: e.status,
        name: fullName(e),
        department: e.department,
        position: e.position,
        hireDate: e.hireDate,
        years,
        band: tenureBand(years),
      }
    })
    .sort((a, b) => b.years - a.years || a.name.localeCompare(b.name))
  const avg = rows.length ? Math.round((rows.reduce((s, r) => s + r.years, 0) / rows.length) * 10) / 10 : 0
  const bands = ['Under 1 year', '1–2 years', '3–4 years', '5–9 years', '10+ years'].map((b) => `${b}: ${rows.filter((r) => r.band === b).length}`)
  return {
    key: 'tenure',
    title: 'Tenure',
    description: `Years of service of active employees as of ${asOf}. Average ${avg} years.`,
    columns: [
      { key: 'name', label: 'Employee' },
      { key: 'department', label: 'Department' },
      { key: 'position', label: 'Position' },
      { key: 'hireDate', label: 'Hired', type: 'date' },
      { key: 'years', label: 'Years', type: 'number' },
      { key: 'band', label: 'Band' },
    ],
    rows,
    notes: [bands.join(' · ')],
  }
}

/* ----------------------------------- Attendance ----------------------------------- */

async function attendanceRange(p: ReportParams) {
  if (p.from > p.to) throw badRequest('“From” must be on or before “To”')
  if ((Date.parse(p.to) - Date.parse(p.from)) / 864e5 > 370) throw badRequest('Use a range of at most a year')
  const staff = (await db().select().from(employees).where(eq(employees.company, p.company))).filter((e) => e.hireDate <= p.to && (e.status !== 'resigned' || (e.separationDate && e.separationDate >= p.from)))
  const summary = await periodAttendance(
    staff.map((e) => e.id),
    p.from,
    p.to,
  )
  return { staff, summary }
}

async function absences(p: ReportParams): Promise<Report> {
  const { staff, summary } = await attendanceRange(p)
  const rows = staff
    .map((e) => {
      const s = summary.get(e.id)!
      return {
        name: fullName(e),
        department: e.department,
        workingDays: s.workingDays - s.upcomingDays,
        absentDays: s.absentDays,
        unpaidLeaveDays: s.unpaidLeaveDays,
        paidLeaveDays: s.paidLeaveDays,
        rate: pct(s.absentDays + s.unpaidLeaveDays, s.workingDays - s.upcomingDays),
        dates: (s.absentDates ?? []).join(', '),
      }
    })
    .filter((r) => r.absentDays || r.unpaidLeaveDays)
    .sort((a, b) => b.absentDays - a.absentDays)
  return {
    key: 'absences',
    title: 'Absences',
    description: `Unexcused absences and leave without pay, ${p.from} to ${p.to}.`,
    columns: [
      { key: 'name', label: 'Employee' },
      { key: 'department', label: 'Department' },
      { key: 'workingDays', label: 'Workdays', type: 'number' },
      { key: 'absentDays', label: 'Absent', type: 'number' },
      { key: 'unpaidLeaveDays', label: 'Leave without pay', type: 'number' },
      { key: 'paidLeaveDays', label: 'Paid leave', type: 'number' },
      { key: 'rate', label: 'Absence rate', type: 'percent' },
      { key: 'dates', label: 'Dates absent' },
    ],
    rows,
    totals: { name: 'Total', absentDays: rows.reduce((s, r) => s + r.absentDays, 0), unpaidLeaveDays: rows.reduce((s, r) => s + r.unpaidLeaveDays, 0) },
  }
}

async function perfectAttendance(p: ReportParams): Promise<Report> {
  const { staff, summary } = await attendanceRange(p)
  const rows = staff
    .filter((e) => e.hireDate <= p.from)
    .map((e) => ({ e, s: summary.get(e.id)! }))
    .filter(({ s }) => s.source === 'dtr' && !s.absentDays && !s.unpaidLeaveDays && !s.lateMinutes && !s.undertimeMinutes && s.workingDays - s.upcomingDays > 0)
    .map(({ e, s }) => ({ name: fullName(e), department: e.department, position: e.position, workingDays: s.workingDays - s.upcomingDays, paidLeaveDays: s.paidLeaveDays }))
    .sort((a, b) => a.department.localeCompare(b.department) || a.name.localeCompare(b.name))
  return {
    key: 'perfect-attendance',
    title: 'Perfect attendance',
    description: `No absence, leave without pay, late or undertime from ${p.from} to ${p.to} (paid leave allowed). Only employees hired before the range.`,
    columns: [
      { key: 'name', label: 'Employee' },
      { key: 'department', label: 'Department' },
      { key: 'position', label: 'Position' },
      { key: 'workingDays', label: 'Workdays', type: 'number' },
      { key: 'paidLeaveDays', label: 'Paid leave days', type: 'number' },
    ],
    rows,
  }
}

async function tardiness(p: ReportParams): Promise<Report> {
  const { staff, summary } = await attendanceRange(p)
  const rows = staff
    .map((e) => {
      const s = summary.get(e.id)!
      return {
        name: fullName(e),
        department: e.department,
        lateDays: s.lateDays ?? 0,
        lateMinutes: s.lateMinutes,
        undertimeDays: s.undertimeDays ?? 0,
        undertimeMinutes: s.undertimeMinutes,
        averageLate: s.lateDays ? Math.round(s.lateMinutes / s.lateDays) : 0,
      }
    })
    .filter((r) => r.lateMinutes || r.undertimeMinutes)
    .sort((a, b) => b.lateMinutes + b.undertimeMinutes - (a.lateMinutes + a.undertimeMinutes))
  return {
    key: 'tardiness',
    title: 'Tardiness',
    description: `Times late and minutes late (after the grace period) and undertime, ${p.from} to ${p.to}.`,
    columns: [
      { key: 'name', label: 'Employee' },
      { key: 'department', label: 'Department' },
      { key: 'lateDays', label: 'Times late', type: 'number' },
      { key: 'lateMinutes', label: 'Minutes late', type: 'number' },
      { key: 'averageLate', label: 'Avg. minutes', type: 'number' },
      { key: 'undertimeDays', label: 'Times undertime', type: 'number' },
      { key: 'undertimeMinutes', label: 'Undertime minutes', type: 'number' },
    ],
    rows,
    totals: { name: 'Total', lateDays: rows.reduce((s, r) => s + r.lateDays, 0), lateMinutes: rows.reduce((s, r) => s + r.lateMinutes, 0), undertimeMinutes: rows.reduce((s, r) => s + r.undertimeMinutes, 0) },
  }
}

async function leaveMonitoring(p: ReportParams): Promise<Report> {
  const staff = (await db().select().from(employees).where(eq(employees.company, p.company))).filter((e) => e.status !== 'resigned')
  const [balances, taken] = await Promise.all([
    leaveBalancesFor(
      staff.map((e) => e.id),
      p.year,
    ),
    db()
      .select()
      .from(leaves)
      .where(
        and(
          gte(leaves.startDate, `${p.year}-01-01`),
          lte(leaves.startDate, `${p.year}-12-31`),
          inArray(leaves.employeeId, db().select({ id: employees.id }).from(employees).where(eq(employees.company, p.company))),
        ),
      ),
  ])
  const rows = staff
    .map((e) => {
      const b = balances.get(e.id) ?? []
      const get = (t: string) => b.find((x) => x.type === t)
      const mine = taken.filter((l) => l.employeeId === e.id)
      return {
        name: fullName(e),
        department: e.department,
        vlUsed: get('vacation')?.used ?? 0,
        vlConverted: get('vacation')?.converted ?? 0,
        vlLeft: get('vacation')?.available ?? 0,
        slUsed: get('sick')?.used ?? 0,
        slLeft: get('sick')?.available ?? 0,
        elUsed: get('emergency')?.used ?? 0,
        unpaid: mine.filter((l) => l.type === 'unpaid' && l.status === 'approved').reduce((s, l) => s + l.days, 0),
        pending: mine.filter((l) => l.status === 'pending').length,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  return {
    key: 'leave-monitoring',
    title: 'Leave monitoring',
    description: `Leave used and left per employee in ${p.year} (VL converted to cash counts as used).`,
    columns: [
      { key: 'name', label: 'Employee' },
      { key: 'department', label: 'Department' },
      { key: 'vlUsed', label: 'VL used', type: 'number' },
      { key: 'vlConverted', label: 'VL converted', type: 'number' },
      { key: 'vlLeft', label: 'VL left', type: 'number' },
      { key: 'slUsed', label: 'SL used', type: 'number' },
      { key: 'slLeft', label: 'SL left', type: 'number' },
      { key: 'elUsed', label: 'Emergency used', type: 'number' },
      { key: 'unpaid', label: 'Without pay', type: 'number' },
      { key: 'pending', label: 'Pending filings', type: 'number' },
    ],
    rows,
  }
}

/* --------------------------------- Government --------------------------------- */

async function bir2316(p: ReportParams): Promise<Report> {
  const joined = await db()
    .select({ e: employees, avatarAt: employeeAvatars.updatedAt })
    .from(employees)
    .leftJoin(employeeAvatars, eq(employeeAvatars.employeeId, employees.id))
    .where(eq(employees.company, p.company))
  const ytd = await yearToDate(
    joined.map(({ e }) => e.id),
    p.year,
    { onlyReleased: true },
  )
  const rows = joined
    .map(({ e, avatarAt }) => {
      const t = ytd.get(e.id)!
      const contributions = new Decimal(t.sss).plus(t.philhealth).plus(t.pagibig)
      const taxDue = annualIncomeTax(t.taxableIncome)
      return {
        employeeId: e.id,
        employeeNo: e.employeeNo,
        displayName: fullName(e),
        department: e.department,
        position: e.position,
        avatarVersion: avatarAt ? avatarAt.toISOString() : null,
        name: `${e.lastName}, ${e.firstName}${e.middleName ? ` ${e.middleName}` : ''}`,
        tin: e.tin,
        address: e.address,
        birthday: e.birthday,
        hireDate: e.hireDate,
        separationDate: e.separationDate,
        gross: t.grossPay,
        thirteenthAndBenefits: t.benefitsExempt,
        otherNonTaxable: money(Decimal.max(new Decimal(t.nonTaxable).minus(t.benefitsExempt), 0)),
        contributions: money(contributions),
        taxable: t.taxableIncome,
        taxDue,
        taxWithheld: t.withholdingTax,
        difference: money(new Decimal(taxDue).minus(t.withholdingTax)),
        cutoffs: t.cutoffs,
      }
    })
    .filter((r) => r.cutoffs > 0)
    .sort((a, b) => a.name.localeCompare(b.name))
  return {
    key: 'bir-2316',
    title: 'BIR Form 2316',
    description: `Certificate of compensation and tax withheld for ${p.year}, from released payslips. Open an employee to print theirs.`,
    columns: [
      { key: 'name', label: 'Employee' },
      { key: 'tin', label: 'TIN' },
      { key: 'gross', label: 'Gross compensation', type: 'money' },
      { key: 'thirteenthAndBenefits', label: '13th month & benefits (exempt)', type: 'money' },
      { key: 'otherNonTaxable', label: 'De minimis & other non-taxable', type: 'money' },
      { key: 'contributions', label: 'SSS/PHIC/HDMF (EE)', type: 'money' },
      { key: 'taxable', label: 'Taxable compensation', type: 'money' },
      { key: 'taxDue', label: 'Tax due', type: 'money' },
      { key: 'taxWithheld', label: 'Tax withheld', type: 'money' },
      { key: 'difference', label: 'Due (refund if negative)', type: 'money' },
    ],
    rows,
    totals: Object.fromEntries(
      ['gross', 'thirteenthAndBenefits', 'otherNonTaxable', 'contributions', 'taxable', 'taxDue', 'taxWithheld', 'difference'].map((k) => [k, sumBy(rows, k)]),
    ),
    notes: ['Compensation from a previous employer this year isn’t included — add it on the form if the employee submits their 2316 from that employer.'],
  }
}

/** Payslip lines of the cut-offs ending in a month (approved or released) */
async function monthLines(month: string, company: Company) {
  const end = addDays(month.endsWith('-12') ? `${Number(month.slice(0, 4)) + 1}-01-01` : `${month.slice(0, 5)}${String(Number(month.slice(5)) + 1).padStart(2, '0')}-01`, -1)
  return db()
    .select({ l: payrollLines })
    .from(payrollLines)
    .innerJoin(payrollPeriods, eq(payrollPeriods.id, payrollLines.periodId))
    .where(and(eq(payrollPeriods.company, company), gte(payrollPeriods.endDate, `${month}-01`), lte(payrollPeriods.endDate, end), inArray(payrollPeriods.status, ['approved', 'released'])))
    .then((r) => r.map((x) => x.l))
}

/** Loan deductions per employee for one agency's loan type, from payslip items */
async function loanPaid(lines: (typeof payrollLines.$inferSelect)[], type: 'sss' | 'pagibig') {
  const loans = await db().select().from(adjustments).where(eq(adjustments.loanType, type))
  const ids = new Set(loans.map((l) => l.id))
  const nameMatch = type === 'sss' ? /\bsss\b/i : /pag-?ibig|hdmf/i
  const out = new Map<string, Decimal>()
  for (const l of lines)
    for (const d of l.deductionItems as LineItem[])
      if ((d.adjustmentId && ids.has(d.adjustmentId)) || (!d.adjustmentId && nameMatch.test(d.label)))
        out.set(l.employeeId, (out.get(l.employeeId) ?? new Decimal(0)).plus(d.amount))
  return out
}

/** SSS Employees' Compensation: ₱10 below a ₱15,000 MSC, ₱30 from ₱15,000 */
export const sssEc = (msc: Decimal.Value) => (new Decimal(msc).lt(15000) ? '10.00' : '30.00')

async function remittance(kind: 'sss' | 'philhealth' | 'pagibig', p: ReportParams): Promise<Report> {
  const lines = await monthLines(p.month, p.company)
  const joined = await db()
    .select({ e: employees, avatarAt: employeeAvatars.updatedAt })
    .from(employees)
    .leftJoin(employeeAvatars, eq(employeeAvatars.employeeId, employees.id))
    .where(eq(employees.company, p.company))
  const byId = new Map(joined.map((row) => [row.e.id, row]))
  const loans = kind === 'philhealth' ? new Map<string, Decimal>() : await loanPaid(lines, kind)
  const ids = [...new Set(lines.map((l) => l.employeeId))]
  const rows = ids
    .map((id) => {
      const found = byId.get(id)!
      const e = found.e
      const mine = lines.filter((l) => l.employeeId === id)
      const s = (k: 'sss' | 'philhealth' | 'pagibig' | 'employerSss' | 'employerPhilhealth' | 'employerPagibig') => mine.reduce((t, l) => t.plus(l[k]), new Decimal(0))
      const ee = s(kind)
      const er = s(kind === 'sss' ? 'employerSss' : kind === 'philhealth' ? 'employerPhilhealth' : 'employerPagibig')
      const base = {
        employeeId: e.id,
        employeeNo: e.employeeNo,
        displayName: fullName(e),
        department: e.department,
        avatarVersion: found.avatarAt ? found.avatarAt.toISOString() : null,
        idNo: e[kind],
        name: `${e.lastName}, ${e.firstName}${e.middleName ? ` ${e.middleName}` : ''}`,
        ee: money(ee),
        er: money(er),
      }
      if (kind === 'sss') {
        const msc = sssMsc(mine[0]?.monthlyBasic ?? e.monthlyBasic)
        const ec = sssEc(msc)
        return { ...base, msc: money(msc), ec, total: money(ee.plus(er).plus(ec)), loan: money(loans.get(id) ?? 0) }
      }
      return { ...base, total: money(ee.plus(er)), ...(kind === 'pagibig' ? { loan: money(loans.get(id) ?? 0) } : {}) }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  const label = { sss: 'SSS', philhealth: 'PhilHealth', pagibig: 'Pag-IBIG' }[kind]
  const idLabel = { sss: 'SSS No.', philhealth: 'PhilHealth No.', pagibig: 'Pag-IBIG MID No.' }[kind]
  const columns: Column[] = [
    { key: 'idNo', label: idLabel },
    { key: 'name', label: 'Name' },
    ...(kind === 'sss' ? [{ key: 'msc', label: 'MSC', type: 'money' as const }] : []),
    { key: 'ee', label: 'Employee share', type: 'money' },
    { key: 'er', label: 'Employer share', type: 'money' },
    ...(kind === 'sss' ? [{ key: 'ec', label: 'EC', type: 'money' as const }] : []),
    { key: 'total', label: 'Total contribution', type: 'money' },
    ...(kind !== 'philhealth' ? [{ key: 'loan', label: 'Loan payments', type: 'money' as const }] : []),
  ]
  const missing = rows.filter((r) => !r.idNo).length
  const employer = await getCompanyProfile(p.company)
  const employerNo = employer[kind]
  return {
    key: `${kind}-remittance`,
    title: `${label} contributions${kind === 'philhealth' ? '' : ' and loans'}`,
    description: `Monthly remittance for ${p.month}: both cut-offs ending that month (approved or released payrolls).`,
    columns,
    rows,
    totals: Object.fromEntries(columns.filter((c) => c.type === 'money' && c.key !== 'msc').map((c) => [c.key, sumBy(rows, c.key)])),
    notes: [
      `Employer: ${employer.name}${employerNo ? ` · ${label} employer no. ${employerNo}` : ` — add the ${label} employer number in Settings → Company profile`}`,
      ...(missing ? [`${missing} employee(s) have no ${idLabel} on file — add it on their profile before filing.`] : []),
      kind === 'sss' ? 'EC (employer-paid): ₱10 for an MSC below ₱15,000, ₱30 from ₱15,000.' : '',
    ].filter(Boolean),
  }
}

/* ----------------------------------- Payroll ----------------------------------- */

async function periodLines(p: ReportParams) {
  return db()
    .select({
      l: payrollLines,
      periodId: payrollPeriods.id,
      status: payrollPeriods.status,
      label: payrollPeriods.label,
      endDate: payrollPeriods.endDate,
    })
    .from(payrollLines)
    .innerJoin(payrollPeriods, eq(payrollPeriods.id, payrollLines.periodId))
    .where(
      and(
        eq(payrollPeriods.company, p.company),
        gte(payrollPeriods.endDate, p.from),
        lte(payrollPeriods.endDate, p.to),
        inArray(payrollPeriods.status, ['review', 'approved', 'released']),
      ),
    )
}

const employerCost = (l: typeof payrollLines.$inferSelect) => new Decimal(l.employerSss).plus(l.employerPhilhealth).plus(l.employerPagibig)

async function costCenter(p: ReportParams): Promise<Report> {
  const rows = await periodLines(p)
  const depts = new Map<string, { heads: Set<string>; basic: Decimal; ot: Decimal; gross: Decimal; er: Decimal }>()
  for (const { l } of rows) {
    const d = depts.get(l.department) ?? { heads: new Set(), basic: new Decimal(0), ot: new Decimal(0), gross: new Decimal(0), er: new Decimal(0) }
    d.heads.add(l.employeeId)
    d.basic = d.basic.plus(l.basicPay)
    d.ot = d.ot.plus(l.overtimePay)
    d.gross = d.gross.plus(l.grossPay)
    d.er = d.er.plus(employerCost(l))
    depts.set(l.department, d)
  }
  const total = [...depts.values()].reduce((s, d) => s.plus(d.gross).plus(d.er), new Decimal(0))
  const out = [...depts]
    .map(([department, d]) => ({
      department,
      employees: d.heads.size,
      basic: money(d.basic),
      overtime: money(d.ot),
      gross: money(d.gross),
      employer: money(d.er),
      cost: money(d.gross.plus(d.er)),
      share: total.gt(0) ? Math.round(d.gross.plus(d.er).div(total).toNumber() * 1000) / 10 : 0,
    }))
    .sort((a, b) => Number(b.cost) - Number(a.cost))
  return {
    key: 'cost-center',
    title: 'Cost center',
    description: `Payroll cost by department for cut-offs ending ${p.from} to ${p.to} (in review, approved or released).`,
    columns: [
      { key: 'department', label: 'Department' },
      { key: 'employees', label: 'Employees', type: 'number' },
      { key: 'basic', label: 'Basic pay', type: 'money' },
      { key: 'overtime', label: 'Overtime', type: 'money' },
      { key: 'gross', label: 'Gross pay', type: 'money' },
      { key: 'employer', label: 'Employer contributions', type: 'money' },
      { key: 'cost', label: 'Total cost', type: 'money' },
      { key: 'share', label: 'Share', type: 'percent' },
    ],
    rows: out,
    totals: { department: 'Total', basic: sumBy(out, 'basic'), overtime: sumBy(out, 'overtime'), gross: sumBy(out, 'gross'), employer: sumBy(out, 'employer'), cost: sumBy(out, 'cost') },
  }
}

async function payrollCost(p: ReportParams): Promise<Report> {
  const rows = await periodLines(p)
  const periods = new Map<
    string,
    { periodId: string; status: string; label: string; heads: number; gross: Decimal; er: Decimal; net: Decimal; extra: Decimal }
  >()
  for (const { l, periodId, status, label, endDate } of rows) {
    const x = periods.get(endDate) ?? {
      periodId,
      status,
      label,
      heads: 0,
      gross: new Decimal(0),
      er: new Decimal(0),
      net: new Decimal(0),
      extra: new Decimal(0),
    }
    x.heads++
    x.gross = x.gross.plus(l.grossPay)
    x.er = x.er.plus(employerCost(l))
    x.net = x.net.plus(l.netPay)
    x.extra = x.extra.plus(l.extraEarnings)
    periods.set(endDate, x)
  }
  const out = [...periods]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, x]) => ({
      periodId: x.periodId,
      status: x.status,
      period: x.label,
      employees: x.heads,
      gross: money(x.gross),
      extra: money(x.extra),
      employer: money(x.er),
      cost: money(x.gross.plus(x.er)),
      net: money(x.net),
    }))
  return {
    key: 'payroll-cost',
    title: 'Payroll cost',
    description: `Total cost per cut-off (gross pay + employer contributions), ${p.from} to ${p.to}.`,
    columns: [
      { key: 'period', label: 'Cut-off' },
      { key: 'employees', label: 'Employees', type: 'number' },
      { key: 'gross', label: 'Gross pay', type: 'money' },
      { key: 'extra', label: '13th month / bonuses', type: 'money' },
      { key: 'employer', label: 'Employer contributions', type: 'money' },
      { key: 'cost', label: 'Total cost', type: 'money' },
      { key: 'net', label: 'Net paid', type: 'money' },
    ],
    rows: out,
    totals: { period: 'Total', gross: sumBy(out, 'gross'), extra: sumBy(out, 'extra'), employer: sumBy(out, 'employer'), cost: sumBy(out, 'cost'), net: sumBy(out, 'net') },
  }
}

async function overtimeCost(p: ReportParams): Promise<Report> {
  const [rows, ot, joined] = await Promise.all([
    periodLines(p),
    db()
      .select()
      .from(overtime)
      .where(
        and(
          eq(overtime.status, 'approved'),
          gte(overtime.date, p.from),
          lte(overtime.date, p.to),
          inArray(overtime.employeeId, db().select({ id: employees.id }).from(employees).where(eq(employees.company, p.company))),
        ),
      ),
    db()
      .select({ e: employees, avatarAt: employeeAvatars.updatedAt })
      .from(employees)
      .leftJoin(employeeAvatars, eq(employeeAvatars.employeeId, employees.id))
      .where(eq(employees.company, p.company)),
  ])
  const staffById = new Map(joined.map((row) => [row.e.id, row]))
  const byEmp = new Map<string, { pay: Decimal; holiday: Decimal; night: Decimal }>()
  for (const { l } of rows) {
    const x = byEmp.get(l.employeeId) ?? { pay: new Decimal(0), holiday: new Decimal(0), night: new Decimal(0) }
    x.pay = x.pay.plus(l.overtimePay)
    x.holiday = x.holiday.plus(l.holidayPay)
    x.night = x.night.plus(l.nightDiffPay)
    byEmp.set(l.employeeId, x)
  }
  const out = [...byEmp]
    .map(([id, x]) => {
      const found = staffById.get(id)
      const e = found?.e
      return {
        employeeId: id,
        employeeNo: e?.employeeNo ?? '',
        position: e?.position ?? '',
        avatarVersion: found?.avatarAt ? found.avatarAt.toISOString() : null,
        name: e ? fullName(e) : 'Unknown',
        department: e?.department ?? '',
        hours: Math.round(ot.filter((o) => o.employeeId === id).reduce((s, o) => s + o.hours, 0) * 10) / 10,
        overtime: money(x.pay),
        holiday: money(x.holiday),
        night: money(x.night),
        total: money(x.pay.plus(x.holiday).plus(x.night)),
      }
    })
    .filter((r) => Number(r.total) > 0)
    .sort((a, b) => Number(b.total) - Number(a.total))
  return {
    key: 'overtime-cost',
    title: 'Overtime cost',
    description: `Overtime, holiday / rest-day and night differential pay per employee, ${p.from} to ${p.to}.`,
    columns: [
      { key: 'name', label: 'Employee' },
      { key: 'department', label: 'Department' },
      { key: 'hours', label: 'Approved OT hours', type: 'number' },
      { key: 'overtime', label: 'Overtime pay', type: 'money' },
      { key: 'holiday', label: 'Holiday / rest-day pay', type: 'money' },
      { key: 'night', label: 'Night differential', type: 'money' },
      { key: 'total', label: 'Total premium pay', type: 'money' },
    ],
    rows: out,
    totals: { name: 'Total', hours: Math.round(out.reduce((s, r) => s + r.hours, 0) * 10) / 10, overtime: sumBy(out, 'overtime'), holiday: sumBy(out, 'holiday'), night: sumBy(out, 'night'), total: sumBy(out, 'total') },
    notes: ['Approved OT hours are by the date worked; pay is by the cut-off it was paid in.'],
  }
}

/* ----------------------------------- Shipping ----------------------------------- */

async function crewMovement(p: ReportParams): Promise<Report> {
  const rows = await db()
    .select({ a: crewAssignments, firstName: employees.firstName, lastName: employees.lastName, vesselName: vessels.name })
    .from(crewAssignments)
    .innerJoin(employees, eq(employees.id, crewAssignments.employeeId))
    .innerJoin(vessels, eq(vessels.id, crewAssignments.vesselId))
    .where(eq(employees.company, p.company))
  const inRange = rows
    .filter(({ a }) => a.embarkDate <= p.to && (a.disembarkDate ?? '9999-12-31') >= p.from)
    .sort((x, y) => `${x.lastName}${x.a.embarkDate}`.localeCompare(`${y.lastName}${y.a.embarkDate}`))
  return {
    key: 'crew-movement',
    title: 'Crew movement across vessels',
    description: `Every stint aboard that overlaps ${p.from} to ${p.to}, per seafarer in order.`,
    columns: [
      { key: 'name', label: 'Seafarer' },
      { key: 'vessel', label: 'Vessel' },
      { key: 'rank', label: 'Rank' },
      { key: 'embarkDate', label: 'Embarked', type: 'date' },
      { key: 'embarkPort', label: 'Port' },
      { key: 'disembarkDate', label: 'Disembarked', type: 'date' },
      { key: 'disembarkPort', label: 'Port' },
      { key: 'reason', label: 'Reason' },
      { key: 'days', label: 'Days aboard', type: 'number' },
    ],
    rows: inRange.map(({ a, firstName, lastName, vesselName }) => ({
      name: `${lastName}, ${firstName}`,
      vessel: vesselName,
      rank: a.rank,
      embarkDate: a.embarkDate,
      embarkPort: a.embarkPort,
      disembarkDate: a.disembarkDate ?? 'Aboard',
      disembarkPort: a.disembarkPort,
      reason: (a.disembarkReason ?? '').replaceAll('_', ' '),
      days: stintDays(a),
    })),
  }
}

async function vesselManning(p: ReportParams): Promise<Report> {
  const [list, aboard] = await Promise.all([db().select().from(vessels).where(eq(vessels.company, p.company)), currentCrew(p.company)])
  return {
    key: 'vessel-manning',
    title: 'Vessel manning',
    description: 'Crew aboard each vessel now against its required complement.',
    columns: [
      { key: 'vessel', label: 'Vessel' },
      { key: 'type', label: 'Type' },
      { key: 'status', label: 'Status' },
      { key: 'complement', label: 'Required', type: 'number' },
      { key: 'aboard', label: 'Aboard', type: 'number' },
      { key: 'gap', label: 'Short by', type: 'number' },
      { key: 'crew', label: 'Crew aboard' },
    ],
    rows: list
      .map((v) => {
        const crew = aboard.filter((c) => c.a.vesselId === v.id)
        return {
          vessel: v.name,
          type: v.type,
          status: v.status.replace('_', ' '),
          complement: v.complement,
          aboard: crew.length,
          gap: v.complement ? Math.max(0, v.complement - crew.length) : null,
          crew: crew.map((c) => `${c.a.rank}: ${c.firstName} ${c.lastName}`).join('; '),
        }
      })
      .sort((a, b) => a.vessel.localeCompare(b.vessel)),
  }
}

async function licenseExpiry(p: ReportParams): Promise<Report> {
  const rows = await licenses(90, p.company)
  return {
    key: 'license-expiry',
    title: 'License expiry',
    description: 'Certificates and licenses that have expired or expire within 90 days.',
    columns: [
      { key: 'employeeName', label: 'Employee' },
      { key: 'department', label: 'Department' },
      { key: 'name', label: 'License / certificate' },
      { key: 'number', label: 'Number' },
      { key: 'expiryDate', label: 'Expires', type: 'date' },
      { key: 'daysLeft', label: 'Days left', type: 'number' },
      { key: 'state', label: 'State' },
    ],
    rows,
  }
}

async function cadetReport(p: ReportParams): Promise<Report> {
  const list = await db().select({ c: cadets, vesselName: vessels.name }).from(cadets).leftJoin(vessels, eq(vessels.id, cadets.vesselId)).where(eq(cadets.company, p.company))
  return {
    key: 'cadets',
    title: 'Cadetship',
    description: 'Every cadet with their stage and shipboard training progress.',
    columns: [
      { key: 'name', label: 'Cadet' },
      { key: 'school', label: 'School' },
      { key: 'course', label: 'Course' },
      { key: 'batch', label: 'Batch' },
      { key: 'stage', label: 'Stage' },
      { key: 'vessel', label: 'Vessel' },
      { key: 'seaDays', label: 'Sea days', type: 'number' },
      { key: 'required', label: 'Required', type: 'number' },
    ],
    rows: list
      .map(({ c, vesselName }) => ({
        name: `${c.lastName}, ${c.firstName}`,
        school: c.school,
        course: c.course.toUpperCase(),
        batch: c.batch,
        stage: c.stage,
        vessel: vesselName ?? '',
        seaDays: c.embarkDate ? stintDays({ embarkDate: c.embarkDate, disembarkDate: c.disembarkDate }) : 0,
        required: c.requiredSeaDays,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

/* ----------------------------------- Catalog ----------------------------------- */

export const reportCatalog = {
  demographics: { group: 'Workforce', params: [] as string[], run: demographics },
  'org-chart': { group: 'Workforce', params: [], run: orgChart },
  attrition: { group: 'Workforce', params: ['year'], run: attrition },
  'employee-profile': { group: 'Workforce', params: [], run: employeeProfile },
  tenure: { group: 'Workforce', params: [], run: tenure },
  absences: { group: 'Attendance', params: ['from', 'to'], run: absences },
  'perfect-attendance': { group: 'Attendance', params: ['from', 'to'], run: perfectAttendance },
  'leave-monitoring': { group: 'Attendance', params: ['year'], run: leaveMonitoring },
  tardiness: { group: 'Attendance', params: ['from', 'to'], run: tardiness },
  'bir-2316': { group: 'Government', params: ['year'], run: bir2316 },
  'sss-remittance': { group: 'Government', params: ['month'], run: (p: ReportParams) => remittance('sss', p) },
  'philhealth-remittance': { group: 'Government', params: ['month'], run: (p: ReportParams) => remittance('philhealth', p) },
  'pagibig-remittance': { group: 'Government', params: ['month'], run: (p: ReportParams) => remittance('pagibig', p) },
  'cost-center': { group: 'Payroll', params: ['from', 'to'], run: costCenter },
  'payroll-cost': { group: 'Payroll', params: ['from', 'to'], run: payrollCost },
  'overtime-cost': { group: 'Payroll', params: ['from', 'to'], run: overtimeCost },
  'crew-movement': { group: 'Shipping', params: ['from', 'to'], run: crewMovement },
  'vessel-manning': { group: 'Shipping', params: [], run: vesselManning },
  'license-expiry': { group: 'Shipping', params: [], run: licenseExpiry },
  cadets: { group: 'Shipping', params: [], run: cadetReport },
} satisfies Record<string, { group: string; params: string[]; run: (p: ReportParams) => Promise<Report> }>

export type ReportKey = keyof typeof reportCatalog
