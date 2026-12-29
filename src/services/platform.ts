import { createHash, randomBytes } from 'node:crypto'
import { and, eq, getTableName, gte, inArray, is, lte } from 'drizzle-orm'
import { PgTable } from 'drizzle-orm/pg-core'
import { db, schema, type Exec, type Tx } from '../db/index.js'
import {
  adjustments,
  applicants,
  attendance,
  biometricDevices,
  crewAssignments,
  employeeAvatars,
  employeeRecords,
  employeeRequests,
  employees,
  finalPays,
  leaves,
  notifications,
  overtime,
  payrollLines,
  payrollPeriods,
  settings,
  users,
  type GeoPoint,
} from '../db/schema.js'
import { addDays, manilaDate, manilaMinutes } from '../lib/dates.js'
import { punchKeys } from './attendance.js'
import { reopenForAttendance } from './payroll.js'
import { employeeShifts } from './schedule.js'

/* ---------------------------------- Settings ---------------------------------- */

async function readSetting<T extends object>(key: string, fallback: T, q: Exec = db()): Promise<T> {
  const [row] = await q.select().from(settings).where(eq(settings.key, key))
  return row ? ({ ...fallback, ...(row.value as object) } as T) : fallback
}

export async function writeSetting(key: string, value: unknown, q: Exec = db()) {
  await q.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } })
}

/* ------------------------------- Data privacy (#86) ------------------------------- */

export type PrivacySettings = {
  /** Bump it when the notice changes: everyone is asked to acknowledge the new version */
  noticeVersion: string
  notice: string
  /** Years after separation before personal data may be erased (payroll records must be kept for audits) */
  retentionYears: number
}

export const defaultPrivacy: PrivacySettings = {
  noticeVersion: '2026-11',
  notice:
    'Aznar Shipping Corp. collects and processes your personal information (identity, contact, government IDs, family, ' +
    'education, employment, attendance, payroll and health records) to manage your employment, pay you correctly, and ' +
    'meet our obligations to the BIR, SSS, PhilHealth, Pag-IBIG, DOLE and MARINA. Only authorized HR and payroll staff ' +
    'can see it. It is kept while you are employed and for the retention period after you leave, then erased. Under the ' +
    'Data Privacy Act of 2012 (RA 10173) you may ask to see, correct or get a copy of your data, or raise a concern with ' +
    'our Data Protection Officer through HR.',
  retentionYears: 5,
}

export const getPrivacy = (q?: Exec) => readSetting('privacy', defaultPrivacy, q)

/** The first day personal data of someone separated on `separationDate` may be erased. */
export function erasableFrom(separationDate: string, retentionYears: number) {
  const [y, m, d] = separationDate.split('-').map(Number)
  // Date.UTC rolls 29 Feb into 1 Mar in non-leap years
  return new Date(Date.UTC(y + retentionYears, m - 1, d)).toISOString().slice(0, 10)
}

/** Separated employees whose retention period is over and who haven't been anonymized yet. */
export async function dueForErasure(q: Exec = db()) {
  const { retentionYears } = await getPrivacy(q)
  const today = manilaDate()
  const rows = await q
    .select({ id: employees.id, employeeNo: employees.employeeNo, firstName: employees.firstName, lastName: employees.lastName, separationDate: employees.separationDate, anonymizedAt: employees.anonymizedAt })
    .from(employees)
    .where(eq(employees.status, 'resigned'))
  return rows
    .filter((e) => !e.anonymizedAt && e.separationDate && erasableFrom(e.separationDate, retentionYears) <= today)
    .map((e) => ({ employeeId: e.id, employeeNo: e.employeeNo, name: `${e.firstName} ${e.lastName}`, separationDate: e.separationDate!, erasableFrom: erasableFrom(e.separationDate!, retentionYears) }))
}

/** Everything held about one employee (a data-subject access request), without secrets. */
export async function personalDataExport(employeeId: string, q: Exec = db()) {
  const [e] = await q.select().from(employees).where(eq(employees.id, employeeId))
  if (!e) return null
  const [records, att, lv, req, ot, pay, loans, crew, final, account, apps] = await Promise.all([
    q.select().from(employeeRecords).where(eq(employeeRecords.employeeId, employeeId)),
    q.select().from(attendance).where(eq(attendance.employeeId, employeeId)),
    q.select().from(leaves).where(eq(leaves.employeeId, employeeId)),
    q.select().from(employeeRequests).where(eq(employeeRequests.employeeId, employeeId)),
    q.select().from(overtime).where(eq(overtime.employeeId, employeeId)),
    q.select().from(payrollLines).where(eq(payrollLines.employeeId, employeeId)),
    q.select().from(adjustments).where(eq(adjustments.employeeId, employeeId)),
    q.select().from(crewAssignments).where(eq(crewAssignments.employeeId, employeeId)),
    q.select().from(finalPays).where(eq(finalPays.employeeId, employeeId)),
    q
      .select({ email: users.email, role: users.role, active: users.active, lastLoginAt: users.lastLoginAt, createdAt: users.createdAt })
      .from(users)
      .where(eq(users.employeeId, employeeId)),
    q.select().from(applicants).where(eq(applicants.employeeId, employeeId)),
  ])
  return {
    exportedAt: new Date().toISOString(),
    subject: { employeeNo: e.employeeNo, name: `${e.firstName} ${e.middleName ? `${e.middleName} ` : ''}${e.lastName}` },
    profile: e,
    account,
    records,
    attendance: att,
    leaves: lv,
    requests: req,
    overtime: ot,
    payslips: pay,
    loansAndAdjustments: loans,
    seaService: crew,
    finalPay: final,
    application: apps,
  }
}

/** Personal record kinds erased on anonymization (pay-related history like movement/appraisal goes too; payslips stay). */
const ANON = 'Former employee'

/**
 * Erase someone's identity after the retention period: profile fields, 201 records, photo, notifications and the
 * AZONE login go; payslips, attendance and final pay stay (needed for audits) but no longer name the person.
 */
export async function anonymizeEmployee(employeeId: string, tx: Tx) {
  const [e] = await tx.select().from(employees).where(eq(employees.id, employeeId)).for('update')
  if (!e) return null
  const label = `${ANON} ${e.employeeNo}`
  await tx
    .update(employees)
    .set({
      firstName: ANON,
      middleName: '',
      lastName: e.employeeNo,
      email: '',
      birthday: null,
      phone: '',
      address: '',
      permanentAddress: '',
      manager: '',
      bankName: '',
      bankAccount: '',
      sss: '',
      philhealth: '',
      pagibig: '',
      tin: '',
      emergencyName: '',
      emergencyRelation: '',
      emergencyPhone: '',
      gender: '',
      civilStatus: '',
      spouseName: '',
      skills: [],
      anonymizedAt: new Date(),
    })
    .where(eq(employees.id, employeeId))
  await tx.delete(employeeRecords).where(eq(employeeRecords.employeeId, employeeId))
  await tx.delete(employeeAvatars).where(eq(employeeAvatars.employeeId, employeeId))
  await tx.delete(notifications).where(eq(notifications.employeeId, employeeId))
  await tx.update(employeeRequests).set({ details: '(erased)', data: null }).where(eq(employeeRequests.employeeId, employeeId))
  await tx.update(leaves).set({ reason: '' }).where(eq(leaves.employeeId, employeeId))
  await tx.update(attendance).set({ geo: null }).where(eq(attendance.employeeId, employeeId))
  await tx.update(payrollLines).set({ name: label }).where(eq(payrollLines.employeeId, employeeId))
  await tx.delete(applicants).where(eq(applicants.employeeId, employeeId))
  await tx.delete(users).where(and(eq(users.employeeId, employeeId), eq(users.role, 'employee')))
  // A staff account linked to them keeps working (it's someone else's job), just unlinked
  await tx.update(users).set({ employeeId: null }).where(eq(users.employeeId, employeeId))
  return label
}

/* ------------------------------- Geo-tagging (#88) ------------------------------- */

export type GeoSite = { name: string; lat: number; lng: number; radius: number }
export type GeofenceSettings = {
  /** off = ignore location; record = save it when the phone sends it; enforce = require it, inside a site if any are set */
  mode: 'off' | 'record' | 'enforce'
  sites: GeoSite[]
}
export const defaultGeofence: GeofenceSettings = { mode: 'record', sites: [] }
export const getGeofence = (q?: Exec) => readSetting('geofence', defaultGeofence, q)

/** Great-circle distance in metres */
export function distanceMetres(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return Math.round(2 * 6371000 * Math.asin(Math.sqrt(h)))
}

/**
 * Tag a punch location against the allowed sites. A punch counts as inside when it's within the site radius,
 * allowing for GPS accuracy up to 50 m.
 */
export function tagLocation(point: { lat: number; lng: number; accuracy: number }, sites: GeoSite[]): GeoPoint {
  const p: GeoPoint = { lat: point.lat, lng: point.lng, accuracy: Math.round(point.accuracy) }
  if (!sites.length) return p
  const nearest = sites.map((s) => ({ s, d: distanceMetres(point, s) })).sort((a, b) => a.d - b.d)[0]
  return { ...p, site: nearest.s.name, distance: nearest.d, outside: nearest.d > nearest.s.radius + Math.min(point.accuracy, 50) }
}

/* ----------------------------- Biometric devices (#84) ----------------------------- */

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')

export function newDeviceKey() {
  const key = `azb_${randomBytes(24).toString('base64url')}`
  return { key, keyHash: hashKey(key), keyPrefix: key.slice(0, 8) }
}

export async function deviceForKey(key: string) {
  if (!key) return null
  const [d] = await db()
    .select()
    .from(biometricDevices)
    .where(and(eq(biometricDevices.keyHash, hashKey(key)), eq(biometricDevices.active, true)))
  return d ?? null
}

type Kind = (typeof punchKeys)[number]
export type DevicePunch = { employeeNo: string; at: Date; kind?: Kind }

/**
 * Turn a day's punches (oldest first) into time in / break / time out. Explicit kinds win; otherwise the first is
 * time in, the last time out, and with four or more the 2nd and 2nd-to-last are the break.
 */
export function assignPunches(list: { at: Date; kind?: Kind }[]): Record<Kind, Date | null> {
  const out: Record<Kind, Date | null> = { timeIn: null, breakOut: null, breakIn: null, timeOut: null }
  const sorted = [...list].sort((a, b) => a.at.getTime() - b.at.getTime())
  // Same punch sent twice (or a double tap on the reader) within a minute
  const unique = sorted.filter((p, i) => i === 0 || p.kind !== sorted[i - 1].kind || p.at.getTime() - sorted[i - 1].at.getTime() >= 60_000)
  const typed = unique.filter((p) => p.kind)
  const untyped = unique.filter((p) => !p.kind).filter((p) => !typed.some((t) => Math.abs(t.at.getTime() - p.at.getTime()) < 60_000))
  for (const p of typed) out[p.kind!] = p.at
  if (untyped.length) {
    const all = [...untyped, ...(['timeIn', 'breakOut', 'breakIn', 'timeOut'] as Kind[]).filter((k) => out[k]).map((k) => ({ at: out[k]! }))].sort(
      (a, b) => a.at.getTime() - b.at.getTime(),
    )
    const n = all.length
    out.timeIn = all[0].at
    out.timeOut = n > 1 ? all[n - 1].at : null
    out.breakOut = n >= 4 ? all[1].at : null
    out.breakIn = n >= 4 ? all[n - 2].at : null
  }
  if (!!out.breakOut !== !!out.breakIn) {
    out.breakOut = null
    out.breakIn = null
  }
  return out
}

/** The work day a punch belongs to: early-morning punches of a shift that runs past midnight go to the day before. */
function workDayOf(at: Date, shift: { startMinutes: number; endMinutes: number }) {
  const day = manilaDate(at)
  const overnight = shift.endMinutes < shift.startMinutes
  return overnight && manilaMinutes(at) < shift.endMinutes + 4 * 60 ? addDays(day, -1) : day
}

/**
 * Save punches pushed by a biometric device. Days HR already typed or uploaded are left alone, and days inside a
 * payroll under review / approved / released are skipped; a computed payroll goes back to draft.
 */
export async function ingestPunches(deviceId: string, punches: DevicePunch[]) {
  const errors: string[] = []
  const nos = [...new Set(punches.map((p) => p.employeeNo))]
  const staff = await db()
    .select({ id: employees.id, employeeNo: employees.employeeNo, status: employees.status, hireDate: employees.hireDate, company: employees.company })
    .from(employees)
    .where(inArray(employees.employeeNo, nos))
  const byNo = new Map(staff.map((e) => [e.employeeNo, e]))
  const shifts = await employeeShifts(staff.map((e) => e.id))
  const now = Date.now()

  const groups = new Map<string, { employeeId: string; company: string; date: string; punches: { at: Date; kind?: Kind }[] }>()
  let skipped = 0
  for (const p of punches) {
    const e = byNo.get(p.employeeNo)
    if (!e || e.status === 'resigned') {
      errors.push(`Unknown or separated employee no. ${p.employeeNo}`)
      skipped++
      continue
    }
    if (p.at.getTime() > now + 5 * 60_000) {
      errors.push(`${p.employeeNo}: punch at ${p.at.toISOString()} is in the future (check the device clock)`)
      skipped++
      continue
    }
    const date = workDayOf(p.at, shifts.get(e.id)!)
    if (date < e.hireDate) {
      skipped++
      continue
    }
    const key = `${e.id}|${date}`
    if (!groups.has(key)) groups.set(key, { employeeId: e.id, company: e.company, date, punches: [] })
    groups.get(key)!.punches.push({ at: p.at, kind: p.kind })
  }

  let saved = 0
  const dates = [...new Set([...groups.values()].map((g) => g.date))].sort()
  if (dates.length) {
    await db().transaction(async (tx) => {
      const periods = await tx
        .select()
        .from(payrollPeriods)
        .where(and(lte(payrollPeriods.startDate, dates[dates.length - 1]), gte(payrollPeriods.endDate, dates[0])))
      // Each company has its own cut-offs: only the companies of the punching employees are touched
      const companiesHere = new Set([...groups.values()].map((g) => g.company))
      const lockedDates = new Set<string>()
      for (const p of periods) {
        if (!companiesHere.has(p.company)) continue
        const inside = dates.filter((d) => p.startDate <= d && d <= p.endDate && [...groups.values()].some((g) => g.company === p.company && g.date === d))
        if (!inside.length) continue
        if (p.status === 'draft' || p.status === 'computed') await reopenForAttendance(p.id, tx)
        else inside.forEach((d) => lockedDates.add(`${p.company}|${d}`))
      }
      for (const g of groups.values()) {
        if (lockedDates.has(`${g.company}|${g.date}`)) {
          errors.push(`${g.date}: that payroll is already locked — ask HR to correct it`)
          skipped += g.punches.length
          continue
        }
        const [existing] = await tx
          .select()
          .from(attendance)
          .where(and(eq(attendance.employeeId, g.employeeId), eq(attendance.date, g.date)))
          .for('update')
        if (existing && (existing.source === 'manual' || existing.source === 'upload')) {
          // HR's own entry wins over the device
          skipped += g.punches.length
          continue
        }
        const prior = existing ? punchKeys.filter((k) => existing[k]).map((k) => ({ at: existing[k]!, kind: k })) : []
        const t = assignPunches([...prior, ...g.punches])
        await tx
          .insert(attendance)
          .values({ employeeId: g.employeeId, date: g.date, ...t, source: 'biometric', deviceId })
          .onConflictDoUpdate({ target: [attendance.employeeId, attendance.date], set: { ...t, source: 'biometric', deviceId, updatedAt: new Date() } })
        saved += g.punches.length
      }
    })
  }
  const batch = { received: punches.length, saved, skipped, errors: [...new Set(errors)].slice(0, 20) }
  await db().update(biometricDevices).set({ lastSeenAt: new Date(), lastBatch: batch }).where(eq(biometricDevices.id, deviceId))
  return batch
}

/* --------------------------------- Backup (#83) --------------------------------- */

/** Secrets never leave the database, not even in a backup */
const SECRET_COLUMNS: Record<string, string[]> = {
  users: ['passwordHash'],
  biometric_devices: ['keyHash'],
}
const SKIP_TABLES = new Set(['password_reset_tokens'])

/** Every table as JSON rows — HR's offline copy on top of Supabase's own daily backups. */
export async function backupSnapshot(q: Exec = db()) {
  const tables: Record<string, unknown[]> = {}
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue
    const name = getTableName(value)
    if (SKIP_TABLES.has(name)) continue
    const rows = (await q.select().from(value)) as Record<string, unknown>[]
    const secret = SECRET_COLUMNS[name] ?? []
    tables[name] = secret.length ? rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !secret.includes(k)))) : rows
  }
  return {
    app: 'aznar-api',
    createdAt: new Date().toISOString(),
    counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])),
    tables,
  }
}
