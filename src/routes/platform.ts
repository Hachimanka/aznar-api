import bcrypt from 'bcryptjs'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, type Tx } from '../db/index.js'
import { applicantStages, applicants, biometricDevices, employees, preEmploymentDocs, settings, users, type ApplicantStage } from '../db/schema.js'
import { badRequest, conflict, forbidden, handler, isoDay, notFound, parse, pesoString, uuid } from '../lib/http.js'
import { manilaDate } from '../lib/dates.js'
import { allPermissions, permissionsOf, roleLabels, roleMatrix, staffRoles, type Permission, type StaffRole } from '../lib/permissions.js'
import { auth, requirePermission } from '../middleware/auth.js'
import { audit } from '../services/core.js'
import { saveRoleMatrix } from '../services/roles.js'
import {
  anonymizeEmployee,
  backupSnapshot,
  defaultGeofence,
  dueForErasure,
  erasableFrom,
  getGeofence,
  getPrivacy,
  newDeviceKey,
  personalDataExport,
  writeSetting,
} from '../services/platform.js'
import { temporaryPassword } from './passwordResets.js'

/** Phase 6: access rights, data privacy, biometric devices, geo-fencing, backup and applicant tracking. Mounted under /apay. */
export const platformRouter = Router()

/** Access rights, erasure and backups stay with HR itself, so another role can never grant itself more. */
const hrOnly = (req: Request, _res: Response, next: NextFunction) => (auth(req).role === 'hr' ? next() : next(forbidden('Only HR can do this')))

/* ------------------------------- Access rights (#85) ------------------------------- */

const otherRoles = staffRoles.filter((r): r is Exclude<StaffRole, 'hr'> => r !== 'hr')

/** What the signed-in account may do now (the APAY menu refreshes from this) */
platformRouter.get(
  '/me',
  handler(async (req) => ({ role: auth(req).role, permissions: permissionsOf(auth(req).role) })),
)

const staffAccount = (u: typeof users.$inferSelect) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  title: u.title,
  role: u.role,
  active: u.active,
  employeeId: u.employeeId,
  lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
})

platformRouter.get(
  '/access',
  requirePermission('settings.manage'),
  handler(async () => {
    const accounts = await db()
      .select()
      .from(users)
      .where(inArray(users.role, staffRoles))
      .orderBy(asc(users.role), asc(users.name))
    return { permissions: allPermissions, roles: roleLabels, matrix: roleMatrix(), accounts: accounts.map(staffAccount) }
  }),
)

const permissionList = z.array(z.enum(allPermissions as [Permission, ...Permission[]])).max(allPermissions.length)
platformRouter.put(
  '/access/roles',
  hrOnly,
  handler(async (req) => {
    const input = parse(z.object({ payroll_admin: permissionList, finance: permissionList, management: permissionList }), req.body)
    const m = Object.fromEntries(otherRoles.map((r) => [r, [...new Set(input[r])]])) as typeof input
    const saved = await saveRoleMatrix(m)
    await audit(req, 'Changed access rights', otherRoles.map((r) => `${roleLabels[r]}: ${m[r].length || 'none'}`).join(' · '))
    return { matrix: saved }
  }),
)

const accountRole = z.enum(staffRoles as [StaffRole, ...StaffRole[]])

/**
 * Give someone a staff role. A new email gets a new account with a temporary password; an existing AZONE account
 * (an employee) is promoted and keeps their password — their AZONE access doesn't change.
 */
platformRouter.post(
  '/access/accounts',
  hrOnly,
  handler(async (req, res) => {
    const input = parse(
      z.object({ name: z.string().trim().min(2).max(100), email: z.email(), title: z.string().trim().max(100).default(''), role: accountRole }),
      req.body,
    )
    const email = input.email.toLowerCase()
    const [existing] = await db().select().from(users).where(eq(users.email, email))
    if (existing) {
      if (existing.role !== 'employee') throw conflict(`${email} already has ${roleLabels[existing.role as StaffRole]} access`)
      const [u] = await db()
        .update(users)
        .set({ role: input.role, title: input.title || existing.title, active: true })
        .where(eq(users.id, existing.id))
        .returning()
      await audit(req, 'Gave APAY access', `${u.name} · ${roleLabels[input.role]}`)
      return { account: staffAccount(u), temporaryPassword: null }
    }
    const temp = temporaryPassword()
    const [u] = await db()
      .insert(users)
      .values({ email, name: input.name, title: input.title, role: input.role, passwordHash: await bcrypt.hash(temp, 10), mustChangePassword: true })
      .returning()
    await audit(req, 'Added APAY account', `${u.name} · ${roleLabels[input.role]}`)
    res.status(201)
    return { account: staffAccount(u), temporaryPassword: temp }
  }),
)

platformRouter.put(
  '/access/accounts/:id',
  hrOnly,
  handler(async (req) => {
    const id = uuid(req.params.id, 'Account')
    const input = parse(
      z.object({ role: z.enum(['employee', ...staffRoles] as [string, ...string[]]).optional(), active: z.boolean().optional(), title: z.string().trim().max(100).optional() }),
      req.body,
    )
    const [u] = await db().select().from(users).where(eq(users.id, id))
    if (!u || !staffRoles.includes(u.role as StaffRole)) throw notFound('Staff account')
    if (id === auth(req).userId && ((input.role && input.role !== u.role) || input.active === false)) throw badRequest('You can’t change your own access')
    if (input.role === 'employee' && !u.employeeId) throw badRequest('This account isn’t linked to an employee — deactivate it instead')
    const losesHr = u.role === 'hr' && ((input.role && input.role !== 'hr') || input.active === false)
    if (losesHr) {
      const [{ n }] = await db()
        .select({ n: sql<number>`count(*)::int` })
        .from(users)
        .where(and(eq(users.role, 'hr'), eq(users.active, true), ne(users.id, id)))
      if (!n) throw conflict('APAY needs at least one active HR account')
    }
    const [saved] = await db()
      .update(users)
      .set({ role: (input.role ?? u.role) as typeof u.role, active: input.active ?? u.active, title: input.title ?? u.title })
      .where(eq(users.id, id))
      .returning()
    const what = [input.role && input.role !== u.role ? `role → ${input.role === 'employee' ? 'AZONE only' : roleLabels[input.role as StaffRole]}` : '', input.active === false ? 'deactivated' : input.active && !u.active ? 'reactivated' : '']
      .filter(Boolean)
      .join(', ')
    await audit(req, 'Changed APAY account', `${u.name}${what ? ` · ${what}` : ''}`)
    return staffAccount(saved)
  }),
)

/* -------------------------------- Data privacy (#86) -------------------------------- */

platformRouter.get(
  '/privacy',
  requirePermission('settings.manage'),
  handler(async () => {
    const settings = await getPrivacy()
    const [counts] = await db()
      .select({
        total: sql<number>`count(*)::int`,
        consented: sql<number>`count(*) filter (where ${employees.privacyConsentVersion} = ${settings.noticeVersion})::int`,
        older: sql<number>`count(*) filter (where ${employees.privacyConsentAt} is not null and ${employees.privacyConsentVersion} <> ${settings.noticeVersion})::int`,
      })
      .from(employees)
      .where(ne(employees.status, 'resigned'))
    return { settings, consent: counts, dueForErasure: await dueForErasure() }
  }),
)

platformRouter.put(
  '/privacy',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const input = parse(
      z.object({ noticeVersion: z.string().trim().min(1).max(30), notice: z.string().trim().min(50).max(5000), retentionYears: z.number().int().min(3).max(30) }),
      req.body,
    )
    const before = await getPrivacy()
    await writeSetting('privacy', input)
    await audit(req, 'Updated privacy settings', `notice ${input.noticeVersion}${before.noticeVersion !== input.noticeVersion ? ' (new version — everyone is asked again)' : ''} · keep ${input.retentionYears} years`)
    return input
  }),
)

platformRouter.get(
  '/employees/:id/privacy',
  handler(async (req) => {
    const id = uuid(req.params.id, 'Employee')
    const [e] = await db().select().from(employees).where(eq(employees.id, id))
    if (!e) throw notFound('Employee')
    const p = await getPrivacy()
    return {
      consentAt: e.privacyConsentAt?.toISOString() ?? null,
      consentVersion: e.privacyConsentVersion || null,
      currentVersion: p.noticeVersion,
      anonymizedAt: e.anonymizedAt?.toISOString() ?? null,
      retentionYears: p.retentionYears,
      erasableFrom: e.status === 'resigned' && e.separationDate ? erasableFrom(e.separationDate, p.retentionYears) : null,
    }
  }),
)

/** A copy of everything held about the employee (their right of access under RA 10173). */
platformRouter.get(
  '/employees/:id/privacy-export',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const data = await personalDataExport(uuid(req.params.id, 'Employee'))
    if (!data) throw notFound('Employee')
    await audit(req, 'Exported personal data', `${data.subject.name} (${data.subject.employeeNo})`)
    return data
  }),
)

/** Erase a separated employee's identity once the retention period is over. HR types the employee no. to confirm. */
platformRouter.post(
  '/employees/:id/anonymize',
  hrOnly,
  handler(async (req) => {
    const id = uuid(req.params.id, 'Employee')
    const { confirm } = parse(z.object({ confirm: z.string() }), req.body)
    const [e] = await db().select().from(employees).where(eq(employees.id, id))
    if (!e) throw notFound('Employee')
    if (e.anonymizedAt) throw conflict('Already erased')
    if (confirm.trim() !== e.employeeNo) throw badRequest('Type the employee no. to confirm')
    if (e.status !== 'resigned' || !e.separationDate) throw conflict('Only separated employees can be erased')
    const { retentionYears } = await getPrivacy()
    const from = erasableFrom(e.separationDate, retentionYears)
    if (from > manilaDate()) throw conflict(`Records must be kept for ${retentionYears} years after separation — erasable from ${from}`)
    const label = await db().transaction(async (tx) => {
      const l = await anonymizeEmployee(id, tx)
      await audit(req, 'Erased personal data', `${e.employeeNo} (separated ${e.separationDate})`, tx)
      return l
    })
    return { ok: true, name: label }
  }),
)

/* ----------------------------- Biometric devices (#84) ----------------------------- */

const apayDevice = (d: typeof biometricDevices.$inferSelect) => ({
  id: d.id,
  name: d.name,
  location: d.location,
  keyPrefix: d.keyPrefix,
  active: d.active,
  lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
  lastBatch: d.lastBatch ?? null,
  createdAt: d.createdAt.toISOString(),
})

const deviceSchema = z.object({ name: z.string().trim().min(2).max(80), location: z.string().trim().max(120).default('') })

platformRouter.get(
  '/devices',
  requirePermission('settings.manage'),
  handler(async () => (await db().select().from(biometricDevices).orderBy(asc(biometricDevices.name))).map(apayDevice)),
)

/** Register a device. Its key is in the response only this once. */
platformRouter.post(
  '/devices',
  requirePermission('settings.manage'),
  handler(async (req, res) => {
    const input = parse(deviceSchema, req.body)
    const k = newDeviceKey()
    const [d] = await db()
      .insert(biometricDevices)
      .values({ ...input, keyHash: k.keyHash, keyPrefix: k.keyPrefix })
      .returning()
    await audit(req, 'Registered biometric device', d.name)
    res.status(201)
    return { device: apayDevice(d), key: k.key }
  }),
)

platformRouter.put(
  '/devices/:id',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const input = parse(deviceSchema.extend({ active: z.boolean().default(true) }), req.body)
    const [d] = await db()
      .update(biometricDevices)
      .set(input)
      .where(eq(biometricDevices.id, uuid(req.params.id, 'Device')))
      .returning()
    if (!d) throw notFound('Device')
    await audit(req, input.active ? 'Updated biometric device' : 'Disabled biometric device', d.name)
    return apayDevice(d)
  }),
)

/** Replace a device's key (e.g. it leaked); the old one stops working at once. */
platformRouter.post(
  '/devices/:id/rotate',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const k = newDeviceKey()
    const [d] = await db()
      .update(biometricDevices)
      .set({ keyHash: k.keyHash, keyPrefix: k.keyPrefix })
      .where(eq(biometricDevices.id, uuid(req.params.id, 'Device')))
      .returning()
    if (!d) throw notFound('Device')
    await audit(req, 'Replaced biometric device key', d.name)
    return { device: apayDevice(d), key: k.key }
  }),
)

platformRouter.delete(
  '/devices/:id',
  requirePermission('settings.manage'),
  handler(async (req, res) => {
    const [d] = await db()
      .delete(biometricDevices)
      .where(eq(biometricDevices.id, uuid(req.params.id, 'Device')))
      .returning()
    if (!d) throw notFound('Device')
    await audit(req, 'Removed biometric device', d.name)
    res.status(204).end()
  }),
)

/* -------------------------------- Geo-fencing (#88) -------------------------------- */

platformRouter.get(
  '/geofence',
  handler(() => getGeofence()),
)

platformRouter.put(
  '/geofence',
  requirePermission('settings.manage'),
  handler(async (req) => {
    const input = parse(
      z.object({
        mode: z.enum(['off', 'record', 'enforce']),
        sites: z
          .array(
            z.object({
              name: z.string().trim().min(2).max(80),
              lat: z.number().min(-90).max(90),
              lng: z.number().min(-180).max(180),
              radius: z.number().int().min(25).max(5000),
            }),
          )
          .max(50)
          .default(defaultGeofence.sites),
      }),
      req.body,
    )
    await writeSetting('geofence', input)
    await audit(req, 'Updated punch location rules', `${input.mode} · ${input.sites.length} site${input.sites.length === 1 ? '' : 's'}`)
    return input
  }),
)

/* ----------------------------------- Backup (#83) ----------------------------------- */

platformRouter.get(
  '/backup',
  hrOnly,
  handler(async (req) => {
    const snap = await backupSnapshot()
    await writeSetting('backup', { lastExportAt: snap.createdAt, by: auth(req).name })
    await audit(req, 'Downloaded a full backup', `${Object.values(snap.counts).reduce((a, b) => a + b, 0)} rows`)
    return snap
  }),
)

platformRouter.get(
  '/backup/status',
  requirePermission('settings.manage'),
  handler(async () => {
    const [row] = await db().select().from(settings).where(eq(settings.key, 'backup'))
    return { lastExportAt: null, by: null, ...((row?.value as object) ?? {}) }
  }),
)

/* ----------------------------- Applicant tracking (#50, #51) ----------------------------- */

const docStatus = z.object({ received: z.boolean(), date: z.union([isoDay, z.literal('')]).optional(), note: z.string().trim().max(200).optional() })
const documentsSchema = z.partialRecord(z.enum(preEmploymentDocs), docStatus)

const applicantSchema = z.object({
  firstName: z.string().trim().min(1).max(60),
  middleName: z.string().trim().max(60).default(''),
  lastName: z.string().trim().min(1).max(60),
  email: z.union([z.email(), z.literal('')]).default(''),
  phone: z.string().trim().max(30).default(''),
  position: z.string().trim().min(2).max(100),
  department: z.string().trim().max(100).default(''),
  source: z.string().trim().max(60).default(''),
  expectedSalary: z.union([pesoString, z.literal('')]).default(''),
  appliedDate: isoDay.optional(),
  interviewAt: z.iso.datetime({ offset: true }).nullable().default(null),
  rating: z.number().int().min(1).max(5).nullable().default(null),
  documents: documentsSchema.default({}),
  notes: z.string().trim().max(3000).default(''),
})

type ApplicantRow = typeof applicants.$inferSelect
const apayApplicant = (a: ApplicantRow) => ({
  ...a,
  expectedSalary: a.expectedSalary ?? '',
  interviewAt: a.interviewAt?.toISOString() ?? null,
  createdAt: a.createdAt.toISOString(),
  updatedAt: a.updatedAt.toISOString(),
  fullName: `${a.firstName} ${a.lastName}`,
  /** Pre-employment requirements received so far */
  documentsReceived: preEmploymentDocs.filter((d) => a.documents[d]?.received).length,
  documentsTotal: preEmploymentDocs.length,
})

/** Stages an applicant can move to from each stage (hired happens through "Hire" → new employee) */
const nextStages: Record<ApplicantStage, ApplicantStage[]> = {
  applied: ['screening', 'interview', 'rejected', 'withdrawn'],
  screening: ['interview', 'rejected', 'withdrawn', 'applied'],
  interview: ['offer', 'rejected', 'withdrawn', 'screening'],
  offer: ['rejected', 'withdrawn', 'interview'],
  hired: [],
  rejected: ['applied'],
  withdrawn: ['applied'],
}

platformRouter.get(
  '/applicants',
  handler(async (req) => {
    const employeeId = typeof req.query.employeeId === 'string' ? uuid(req.query.employeeId, 'Employee') : undefined
    const rows = await db()
      .select()
      .from(applicants)
      .where(employeeId ? eq(applicants.employeeId, employeeId) : undefined)
      .orderBy(desc(applicants.appliedDate), asc(applicants.lastName))
    return rows.map(apayApplicant)
  }),
)

const applicantValues = (input: z.infer<typeof applicantSchema>) => ({
  ...input,
  email: input.email.toLowerCase(),
  expectedSalary: input.expectedSalary || null,
  interviewAt: input.interviewAt ? new Date(input.interviewAt) : null,
})

platformRouter.post(
  '/applicants',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const input = parse(applicantSchema, req.body)
    const appliedDate = input.appliedDate ?? manilaDate()
    const [a] = await db()
      .insert(applicants)
      .values({ ...applicantValues(input), appliedDate, stageHistory: [{ stage: 'applied', date: appliedDate, note: input.source ? `Source: ${input.source}` : '', by: auth(req).name }] })
      .returning()
    await audit(req, 'Added applicant', `${a.firstName} ${a.lastName} · ${a.position}`)
    res.status(201)
    return apayApplicant(a)
  }),
)

platformRouter.put(
  '/applicants/:id',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Applicant')
    const input = parse(applicantSchema, req.body)
    const [cur] = await db().select().from(applicants).where(eq(applicants.id, id))
    if (!cur) throw notFound('Applicant')
    const [a] = await db()
      .update(applicants)
      .set({ ...applicantValues(input), appliedDate: input.appliedDate ?? cur.appliedDate })
      .where(eq(applicants.id, id))
      .returning()
    await audit(req, 'Updated applicant', `${a.firstName} ${a.lastName}`)
    return apayApplicant(a)
  }),
)

platformRouter.post(
  '/applicants/:id/stage',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Applicant')
    const { stage, note } = parse(z.object({ stage: z.enum(applicantStages), note: z.string().trim().max(500).default('') }), req.body)
    const [cur] = await db().select().from(applicants).where(eq(applicants.id, id))
    if (!cur) throw notFound('Applicant')
    if (stage === 'hired') throw badRequest('Use “Hire” to add them as an employee')
    if (!nextStages[cur.stage].includes(stage)) throw conflict(`An applicant in ${cur.stage} can’t move to ${stage}`)
    const [a] = await db()
      .update(applicants)
      .set({ stage, stageHistory: [...cur.stageHistory, { stage, date: manilaDate(), note, by: auth(req).name }] })
      .where(eq(applicants.id, id))
      .returning()
    await audit(req, 'Moved applicant', `${a.firstName} ${a.lastName} → ${stage}`)
    return apayApplicant(a)
  }),
)

platformRouter.delete(
  '/applicants/:id',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const id = uuid(req.params.id, 'Applicant')
    const [cur] = await db().select().from(applicants).where(eq(applicants.id, id))
    if (!cur) throw notFound('Applicant')
    if (cur.employeeId) throw conflict('A hired applicant’s record stays with their 201 file')
    await db().delete(applicants).where(eq(applicants.id, id))
    await audit(req, 'Deleted applicant', `${cur.firstName} ${cur.lastName}`)
    res.status(204).end()
  }),
)

/** Used by POST /apay/employees when HR hires an applicant: links the new 201 file and closes the application. */
export async function markApplicantHired(applicantId: string, employeeId: string, by: string, tx: Tx) {
  const [cur] = await tx.select().from(applicants).where(eq(applicants.id, applicantId)).for('update')
  if (!cur) throw notFound('Applicant')
  if (cur.employeeId || cur.stage === 'hired') throw conflict('This applicant was already hired')
  if (cur.stage === 'rejected' || cur.stage === 'withdrawn') throw conflict(`This applicant is ${cur.stage}`)
  await tx
    .update(applicants)
    .set({ stage: 'hired', employeeId, stageHistory: [...cur.stageHistory, { stage: 'hired', date: manilaDate(), note: '', by }] })
    .where(eq(applicants.id, applicantId))
}
