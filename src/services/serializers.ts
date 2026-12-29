import type { schema } from '../db/index.js'
import { money } from '../lib/money.js'

type Row<T extends { $inferSelect: unknown }> = T['$inferSelect']
type Employee = Row<typeof schema.employees>
type Period = Row<typeof schema.payrollPeriods>
type Line = Row<typeof schema.payrollLines>
type Named = { firstName: string; lastName: string; department: string } | undefined

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : undefined)
const fullName = (e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`

/** Keep only the last few characters of a government ID or account number. */
export function mask(value: string | null | undefined, visible = 3) {
  if (!value) return ''
  const chars = value.split('')
  let shown = 0
  for (let i = chars.length - 1; i >= 0; i--) {
    if (/[0-9A-Za-z]/.test(chars[i])) chars[i] = shown++ < visible ? chars[i] : '•'
  }
  return chars.join('')
}

/* ---------------------------------- AZONE ---------------------------------- */

/** What an employee sees about themselves — no salary, masked government IDs. */
export function azoneEmployee(e: Employee, avatarUrl: string | null = null) {
  return {
    id: e.id,
    employeeNo: e.employeeNo,
    firstName: e.firstName,
    lastName: e.lastName,
    fullName: fullName(e),
    position: e.position,
    department: e.department,
    employmentType: e.employmentType,
    email: e.email,
    phone: e.phone,
    address: e.address,
    birthday: e.birthday ?? '',
    dateHired: e.hireDate,
    manager: e.manager,
    workSchedule: e.workSchedule,
    govIds: { sss: mask(e.sss), philhealth: mask(e.philhealth), pagibig: mask(e.pagibig, 4), tin: mask(e.tin, 6) },
    emergencyContact: { name: e.emergencyName, relation: e.emergencyRelation, phone: e.emergencyPhone },
    avatarUrl,
  }
}

/** A released payroll line rendered as an employee payslip. */
export function azonePayslip(line: Line, period: Period) {
  const lessTime = Number(line.absencesDeduction) + Number(line.lateDeduction)
  return {
    id: line.id,
    periodStart: period.startDate,
    periodEnd: period.endDate,
    payDate: period.payDate,
    gross: money(line.grossPay),
    totalDeductions: money(line.totalDeductions),
    net: money(line.netPay),
    earnings: [
      { label: 'Basic Pay', amount: money(line.basicPay) },
      // Shown only when earned, so older payslips look the same
      ...(Number(line.holidayPay) > 0 ? [{ label: 'Holiday / Rest-day Pay', amount: money(line.holidayPay) }] : []),
      ...(Number(line.nightDiffPay) > 0 ? [{ label: 'Night Differential', amount: money(line.nightDiffPay) }] : []),
      { label: 'Overtime', amount: money(line.overtimePay) },
      ...line.allowanceItems.map((a) => ({ label: a.label, amount: money(a.amount) })),
      // 13th month, bonuses, leave conversion and other one-time earnings
      ...(line.extraItems ?? []).map((x) => ({ label: x.label, amount: money(x.amount) })),
      ...(lessTime > 0 ? [{ label: 'Absences / Late', amount: `-${lessTime.toFixed(2)}` }] : []),
    ],
    deductions: [
      { label: 'SSS Contribution', amount: money(line.sss) },
      { label: 'PhilHealth', amount: money(line.philhealth) },
      { label: 'Pag-IBIG', amount: money(line.pagibig) },
      { label: 'Withholding Tax', amount: money(line.withholdingTax) },
      ...line.deductionItems.map((d) => ({ label: d.label, amount: money(d.amount) })),
    ],
    status: 'released' as const,
  }
}

export function azoneAnnouncement(a: Row<typeof schema.announcements>, commentCount = 0) {
  const firstParagraph = a.body.split('\n')[0] ?? ''
  return {
    id: a.id,
    category: a.category,
    title: a.title,
    excerpt: firstParagraph.length > 160 ? `${firstParagraph.slice(0, 157)}…` : firstParagraph,
    body: a.body,
    publishedAt: a.publishedAt.toISOString(),
    displayUntil: a.displayUntil ?? null,
    imageUrl: a.imageUrl ?? null,
    imageMode: a.imageMode,
    commentCount,
    author: a.author,
    pinned: a.pinned,
  }
}

export const azoneLeave = (l: Row<typeof schema.leaves>) => ({
  id: l.id,
  type: l.type,
  startDate: l.startDate,
  endDate: l.endDate,
  days: l.days,
  reason: l.reason,
  status: l.status,
  filedAt: l.createdAt.toISOString(),
})

export const azoneRequest = (r: Row<typeof schema.employeeRequests>) => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  details: r.details,
  status: r.status,
  filedAt: r.createdAt.toISOString(),
  data: r.data ?? null,
})

export const azoneNotification = (n: Row<typeof schema.notifications>) => ({
  id: n.id,
  kind: n.kind,
  title: n.title,
  body: n.body,
  link: n.link ?? undefined,
  read: n.read,
  createdAt: n.createdAt.toISOString(),
})

type Day = {
  date: string
  timeIn: Date | null
  breakOut: Date | null
  breakIn: Date | null
  timeOut: Date | null
  status: string
  hoursWorked: number
}

export const azoneDay = (d: Day) => ({
  ...d,
  timeIn: iso(d.timeIn) ?? null,
  breakOut: iso(d.breakOut) ?? null,
  breakIn: iso(d.breakIn) ?? null,
  timeOut: iso(d.timeOut) ?? null,
})

/* ----------------------------------- APAY ----------------------------------- */

export function apayEmployee(e: Employee) {
  return {
    id: e.id,
    employeeNo: e.employeeNo,
    company: e.company,
    firstName: e.firstName,
    lastName: e.lastName,
    fullName: fullName(e),
    email: e.email,
    position: e.position,
    department: e.department,
    employmentType: e.employmentType,
    status: e.status,
    monthlyBasic: money(e.monthlyBasic),
    hireDate: e.hireDate,
    taxStatus: e.taxStatus,
    bank: { name: e.bankName, account: mask(e.bankAccount, 4) },
    govIds: { sss: e.sss, philhealth: e.philhealth, pagibig: e.pagibig, tin: e.tin },
    middleName: e.middleName,
    payBasis: e.payBasis,
    level: e.level,
    shiftId: e.shiftId,
  }
}

/** One 201-file record (child, education, training, license, medical result, movement…). */
export const apayEmployeeRecord = (r: Row<typeof schema.employeeRecords>) => ({
  id: r.id,
  employeeId: r.employeeId,
  kind: r.kind,
  data: r.data,
  auto: r.auto,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
})

export function apayPeriod(p: Period) {
  return {
    id: p.id,
    label: p.label,
    start: p.startDate,
    end: p.endDate,
    payDate: p.payDate,
    status: p.status,
    headcount: p.headcount,
    gross: money(p.gross),
    deductions: money(p.deductions),
    net: money(p.net),
    employerContributions: money(p.employerContributions),
    computedAt: iso(p.computedAt),
    approvedBy: p.approvedBy ?? undefined,
    releasedAt: iso(p.releasedAt),
  }
}

export function apayLine(l: Line) {
  return {
    employeeId: l.employeeId,
    employeeNo: l.employeeNo,
    name: l.name,
    department: l.department,
    monthlyBasic: money(l.monthlyBasic),
    basicPay: money(l.basicPay),
    holidayPay: money(l.holidayPay),
    nightDiffPay: money(l.nightDiffPay),
    overtimePay: money(l.overtimePay),
    allowances: money(l.allowances),
    absencesDeduction: money(l.absencesDeduction),
    lateDeduction: money(l.lateDeduction),
    extraEarnings: money(l.extraEarnings),
    extraItems: (l.extraItems ?? []).map((x) => ({ label: x.label, amount: money(x.amount), kind: x.kind, exempt: x.exempt, days: x.days })),
    deductionItems: l.deductionItems.map((d) => ({ label: d.label, amount: money(d.amount) })),
    grossPay: money(l.grossPay),
    sss: money(l.sss),
    philhealth: money(l.philhealth),
    pagibig: money(l.pagibig),
    taxableIncome: money(l.taxableIncome),
    withholdingTax: money(l.withholdingTax),
    otherDeductions: money(l.otherDeductions),
    totalDeductions: money(l.totalDeductions),
    netPay: money(l.netPay),
    employer: { sss: money(l.employerSss), philhealth: money(l.employerPhilhealth), pagibig: money(l.employerPagibig) },
  }
}

export const apayAdjustment = (a: Row<typeof schema.adjustments>, emp: Named) => ({
  id: a.id,
  employeeId: a.employeeId,
  employeeName: emp ? fullName(emp) : 'Unknown',
  kind: a.kind,
  category: a.category,
  name: a.name,
  amount: money(a.amount),
  balance: a.balance != null ? money(a.balance) : undefined,
  loanType: a.loanType ?? undefined,
  principal: a.principal != null ? money(a.principal) : undefined,
  startDate: a.startDate ?? undefined,
  active: a.active,
})

export const apayOvertime = (o: Row<typeof schema.overtime>, emp: Named) => ({
  id: o.id,
  employeeId: o.employeeId,
  employeeName: emp ? fullName(emp) : 'Unknown',
  department: emp?.department ?? '',
  date: o.date,
  hours: o.hours,
  kind: o.kind,
  reason: o.reason,
  status: o.status,
  // Set when it came from an AZONE overtime request (that request is what the Requests inbox shows)
  requestId: o.requestId ?? undefined,
})

export const apayLeave = (l: Row<typeof schema.leaves>, emp: Named) => ({
  id: l.id,
  employeeId: l.employeeId,
  employeeName: emp ? fullName(emp) : 'Unknown',
  department: emp?.department ?? '',
  type: l.type,
  start: l.startDate,
  end: l.endDate,
  days: l.days,
  paid: l.paid,
  status: l.status,
})

export const apayAnnouncement = (a: Row<typeof schema.announcements>, commentCount = 0) => ({
  id: a.id,
  category: a.category,
  title: a.title,
  body: a.body,
  author: a.author,
  publishedAt: a.publishedAt.toISOString(),
  displayUntil: a.displayUntil ?? null,
  imageUrl: a.imageUrl ?? null,
  imageMode: a.imageMode,
  commentCount,
  status: a.status,
  audience: a.audience,
  /** null = posted to every company */
  company: a.company ?? null,
})

export const apayAudit = (a: Row<typeof schema.auditLog>) => ({
  id: a.id,
  at: a.createdAt.toISOString(),
  actor: a.actor,
  action: a.action,
  target: a.target,
})

/** APAY's single-employee view: payroll fields plus what the employee keeps up to date in their AZONE profile. */
export function apayEmployeeProfile(e: Employee, avatarUrl: string | null) {
  return {
    ...apayEmployee(e),
    phone: e.phone,
    address: e.address,
    birthday: e.birthday ?? '',
    manager: e.manager,
    workSchedule: e.workSchedule,
    emergencyContact: { name: e.emergencyName, relation: e.emergencyRelation, phone: e.emergencyPhone },
    gender: e.gender,
    civilStatus: e.civilStatus,
    permanentAddress: e.permanentAddress,
    spouseName: e.spouseName,
    separationDate: e.separationDate ?? undefined,
    separationReason: e.separationReason,
    skills: e.skills,
    privacyConsentAt: e.privacyConsentAt?.toISOString() ?? null,
    privacyConsentVersion: e.privacyConsentVersion,
    anonymizedAt: e.anonymizedAt?.toISOString() ?? null,
    avatarUrl,
  }
}

/** An AZONE request (COE, schedule change, overtime, special leaves…) as HR sees it in APAY's Requests inbox. */
export const apayRequest = (
  r: Row<typeof schema.employeeRequests>,
  emp: Named,
  /** For approved overtime requests: the payable overtime HR recorded */
  ot?: Pick<Row<typeof schema.overtime>, 'date' | 'hours' | 'kind'>,
) => ({
  id: r.id,
  employeeId: r.employeeId,
  employeeName: emp ? fullName(emp) : 'Unknown',
  department: emp?.department ?? '',
  kind: r.kind,
  title: r.title,
  details: r.details,
  status: r.status,
  decidedBy: r.decidedBy ?? undefined,
  filedAt: r.createdAt.toISOString(),
  overtime: ot ? { date: ot.date, hours: ot.hours, kind: ot.kind } : undefined,
  /** Structured fields of a time filing (null for free-text requests) */
  data: r.data ?? null,
  startDate: r.startDate ?? undefined,
  endDate: r.endDate ?? undefined,
  /** HR filed it on the employee's behalf */
  filedByHr: !!r.filedById,
})
