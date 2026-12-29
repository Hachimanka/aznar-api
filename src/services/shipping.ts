import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import { db, type Exec } from '../db/index.js'
import { crewAssignments, employeeRecords, employees, licenseAlerts, vessels, type Company } from '../db/schema.js'
import { addDays, manilaDate } from '../lib/dates.js'
import { badRequest, conflict } from '../lib/http.js'
import { notify } from './core.js'

/* ------------------------------ Crew assignments ------------------------------ */

type Stint = { id?: string; employeeId: string; embarkDate: string; disembarkDate: string | null }

/** Days aboard for one stint, inclusive (an open stint counts up to `asOf`) */
export function stintDays(s: Pick<Stint, 'embarkDate' | 'disembarkDate'>, asOf = manilaDate()) {
  const end = s.disembarkDate ?? asOf
  if (end < s.embarkDate) return 0
  return Math.round((Date.parse(end) - Date.parse(s.embarkDate)) / 864e5) + 1
}

/** Two stints overlap if each starts on or before the other ends (open = still aboard). A transfer may share the day. */
export function overlaps(a: Pick<Stint, 'embarkDate' | 'disembarkDate'>, b: Pick<Stint, 'embarkDate' | 'disembarkDate'>) {
  const aEnd = a.disembarkDate ?? '9999-12-31'
  const bEnd = b.disembarkDate ?? '9999-12-31'
  return a.embarkDate < bEnd && b.embarkDate < aEnd
}

/** A seafarer is on one vessel at a time: refuse a stint that overlaps another of theirs. */
export async function assertNoOverlap(s: Stint, q: Exec) {
  if (s.disembarkDate && s.disembarkDate < s.embarkDate) throw badRequest('Disembarkation can’t be before embarkation')
  if (s.embarkDate > addDays(manilaDate(), 366)) throw badRequest('The embarkation date is too far ahead')
  const others = await q
    .select()
    .from(crewAssignments)
    .where(and(eq(crewAssignments.employeeId, s.employeeId), s.id ? ne(crewAssignments.id, s.id) : undefined))
  const clash = others.find((o) => overlaps(s, o))
  if (clash) {
    const [v] = await q.select({ name: vessels.name }).from(vessels).where(eq(vessels.id, clash.vesselId))
    throw conflict(
      `Overlaps the stint on ${v?.name ?? 'another vessel'} from ${clash.embarkDate}${clash.disembarkDate ? ` to ${clash.disembarkDate}` : ' (still aboard)'}`,
    )
  }
}

/** Who is aboard each vessel now (open stints) */
export async function currentCrew(company?: Company, q: Exec = db()) {
  return q
    .select({
      a: crewAssignments,
      firstName: employees.firstName,
      lastName: employees.lastName,
      employeeNo: employees.employeeNo,
      vesselName: vessels.name,
    })
    .from(crewAssignments)
    .innerJoin(employees, eq(employees.id, crewAssignments.employeeId))
    .innerJoin(vessels, eq(vessels.id, crewAssignments.vesselId))
    .where(and(isNull(crewAssignments.disembarkDate), company ? eq(vessels.company, company) : undefined))
}

/**
 * Keep Fleet & Crew (`crew_assignments`) in sync when an employee's department is set to (or moved away from)
 * a registered vessel of their company.
 * - New employee in a vessel department -> creates an active embarkation stint from `hireDate`.
 * - Employee department changed to a vessel -> transfers from any open stint or embarks them today.
 * - Employee department changed away from their current vessel -> closes that open stint as a transfer.
 */
export async function syncCrewForEmployeeDepartment(
  params: {
    employee: Pick<typeof employees.$inferSelect, 'id' | 'company' | 'department' | 'position' | 'hireDate' | 'status'>
    previousDepartment?: string
    isNew?: boolean
    createdById?: string | null
  },
  q: Exec,
) {
  const { employee, previousDepartment, isNew, createdById } = params
  if (employee.status === 'resigned') return
  if (!isNew && previousDepartment === employee.department) return

  const [[targetVessel], existing] = await Promise.all([
    q
      .select()
      .from(vessels)
      .where(and(eq(vessels.company, employee.company), eq(vessels.name, employee.department))),
    q.select().from(crewAssignments).where(eq(crewAssignments.employeeId, employee.id)),
  ])

  const active = existing.find((s) => !s.disembarkDate)
  const today = manilaDate()

  if (targetVessel) {
    if (active?.vesselId === targetVessel.id) return
    const embarkDate = isNew
      ? employee.hireDate
      : active
        ? today < active.embarkDate
          ? active.embarkDate
          : today
        : today < employee.hireDate
          ? employee.hireDate
          : today

    if (active) {
      await q
        .update(crewAssignments)
        .set({ disembarkDate: embarkDate, disembarkReason: 'transfer' })
        .where(eq(crewAssignments.id, active.id))
    }

    const others = existing.filter((s) => s.id !== active?.id)
    const candidate = { embarkDate, disembarkDate: null }
    if (!others.some((o) => overlaps(o, candidate))) {
      await q.insert(crewAssignments).values({
        employeeId: employee.id,
        vesselId: targetVessel.id,
        rank: employee.position,
        embarkDate,
        embarkPort: targetVessel.homePort || '',
        disembarkDate: null,
        disembarkReason: null,
        remarks: isNew ? 'Assigned on hire' : active ? 'Transferred via employee profile' : 'Assigned via employee profile',
        createdById: createdById ?? null,
      })
    }
    return
  }

  // Moved from a vessel department to an office / shore department: disembark their matching active stint
  if (active && previousDepartment) {
    const [activeVessel] = await q.select({ name: vessels.name }).from(vessels).where(eq(vessels.id, active.vesselId))
    if (activeVessel?.name === previousDepartment) {
      const disembarkDate = today < active.embarkDate ? active.embarkDate : today
      await q
        .update(crewAssignments)
        .set({
          disembarkDate,
          disembarkReason: 'transfer',
          remarks: active.remarks || `Reassigned to ${employee.department}`,
        })
        .where(eq(crewAssignments.id, active.id))
    }
  }
}

/* ------------------------------ License expiry ------------------------------ */

export type LicenseRow = {
  recordId: string
  employeeId: string
  employeeName: string
  department: string
  name: string
  number: string
  issuedBy: string
  expiryDate: string
  daysLeft: number
  state: 'expired' | 'expiring' | 'valid'
}

/** Certifications / licenses with an expiry date. `withinDays` keeps the expired and those expiring within that many days. */
export async function licenses(withinDays: number | null, company?: Company, q: Exec = db()) {
  const today = manilaDate()
  const rows = await q
    .select({ r: employeeRecords, firstName: employees.firstName, lastName: employees.lastName, department: employees.department, status: employees.status })
    .from(employeeRecords)
    .innerJoin(employees, eq(employees.id, employeeRecords.employeeId))
    .where(and(eq(employeeRecords.kind, 'certification'), ne(employees.status, 'resigned'), company ? eq(employees.company, company) : undefined))
  const out: LicenseRow[] = []
  for (const { r, firstName, lastName, department } of rows) {
    const expiry = typeof r.data.expiryDate === 'string' ? r.data.expiryDate : ''
    if (!expiry) continue
    const daysLeft = Math.round((Date.parse(expiry) - Date.parse(today)) / 864e5)
    if (withinDays !== null && daysLeft > withinDays) continue
    out.push({
      recordId: r.id,
      employeeId: r.employeeId,
      employeeName: `${firstName} ${lastName}`,
      department,
      name: String(r.data.name ?? ''),
      number: String(r.data.number ?? ''),
      issuedBy: String(r.data.issuedBy ?? ''),
      expiryDate: expiry,
      daysLeft,
      state: daysLeft < 0 ? 'expired' : daysLeft <= 90 ? 'expiring' : 'valid',
    })
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft)
}

export const ALERT_THRESHOLDS = [60, 30, 0] as const

/**
 * Notify employees (AZONE) when a license is 60 and 30 days from expiry and when it expires. Idempotent: each
 * threshold is sent once per expiry date. Run daily by the Vercel cron, and whenever HR opens the license dashboard.
 */
export async function runLicenseAlerts(q: Exec = db()) {
  const list = await licenses(60, undefined, q)
  if (!list.length) return { sent: 0 }
  const sentBefore = await q
    .select()
    .from(licenseAlerts)
    .where(
      inArray(
        licenseAlerts.recordId,
        list.map((l) => l.recordId),
      ),
    )
  let sent = 0
  for (const l of list) {
    // The tightest threshold reached; skip the looser ones it passed (e.g. a license added 10 days before expiry)
    const threshold = ALERT_THRESHOLDS.find((t) => (t === 0 ? l.daysLeft <= 0 : l.daysLeft <= t && l.daysLeft > (t === 60 ? 30 : 0)))
    if (threshold === undefined) continue
    if (sentBefore.some((s) => s.recordId === l.recordId && s.expiryDate === l.expiryDate && s.threshold <= threshold)) continue
    const inserted = await q
      .insert(licenseAlerts)
      .values({ recordId: l.recordId, expiryDate: l.expiryDate, threshold })
      .onConflictDoNothing()
      .returning()
    if (!inserted.length) continue
    await notify(
      [l.employeeId],
      {
        kind: 'license',
        title: threshold === 0 ? `${l.name} has expired` : `${l.name} expires in ${l.daysLeft} day${l.daysLeft === 1 ? '' : 's'}`,
        body: threshold === 0 ? `It expired on ${l.expiryDate}. Renew it and send HR the new certificate.` : `It expires on ${l.expiryDate}. Please renew it and send HR the new certificate.`,
        link: '/app/profile',
      },
      q,
    )
    sent++
  }
  return { sent }
}
