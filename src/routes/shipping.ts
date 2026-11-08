import { Router } from 'express'
import { and, asc, desc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { cadetStages, cadets, crewAssignments, disembarkReasons, employees, vessels, vesselTypes } from '../db/schema.js'
import { badRequest, conflict, handler, isoDay, notFound, parse, uuid } from '../lib/http.js'
import { manilaDate } from '../lib/dates.js'
import { auth, requirePermission } from '../middleware/auth.js'
import { audit } from '../services/core.js'
import { assertNoOverlap, currentCrew, licenses, runLicenseAlerts, stintDays } from '../services/shipping.js'

/** Phase 5: vessels, embarkation/disembarkation, crew movement, cadetship and license expiry. Mounted under /apay. */
export const shippingRouter = Router()

/* ---------------------------------- Vessels ---------------------------------- */

const vesselSchema = z.object({
  name: z.string().trim().min(2).max(80),
  imoNo: z
    .string()
    .trim()
    .regex(/^(\d{7})?$/, 'IMO number is 7 digits')
    .default(''),
  type: z.enum(vesselTypes).default('other'),
  flag: z.string().trim().max(60).default('Philippines'),
  grossTonnage: z.number().min(0).max(500000).nullable().default(null),
  homePort: z.string().trim().max(80).default(''),
  complement: z.number().int().min(0).max(5000).nullable().default(null),
  status: z.enum(['active', 'drydock', 'laid_up', 'sold']).default('active'),
  notes: z.string().trim().max(1000).default(''),
})

shippingRouter.get(
  '/vessels',
  handler(async () => {
    const [list, aboard] = await Promise.all([db().select().from(vessels).orderBy(asc(vessels.name)), currentCrew()])
    return list.map((v) => ({ ...v, createdAt: undefined, updatedAt: undefined, aboard: aboard.filter((c) => c.a.vesselId === v.id).length }))
  }),
)

async function saveVessel(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(vesselSchema, req.body)
  const dup = await db().select({ id: vessels.id }).from(vessels).where(eq(vessels.name, input.name))
  if (dup.some((d) => d.id !== id)) throw conflict(`There’s already a vessel named ${input.name}`)
  const [v] = id ? await db().update(vessels).set(input).where(eq(vessels.id, id)).returning() : await db().insert(vessels).values(input).returning()
  if (!v) throw notFound('Vessel')
  await audit(req, id ? 'Updated vessel' : 'Added vessel', v.name)
  return v
}

shippingRouter.post(
  '/vessels',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const v = await saveVessel(req)
    res.status(201)
    return v
  }),
)
shippingRouter.put(
  '/vessels/:id',
  requirePermission('employees.manage'),
  handler((req) => saveVessel(req, uuid(req.params.id, 'Vessel'))),
)

/** One vessel: who's aboard now and every stint, newest first */
shippingRouter.get(
  '/vessels/:id',
  handler(async (req) => {
    const id = uuid(req.params.id, 'Vessel')
    const [v] = await db().select().from(vessels).where(eq(vessels.id, id))
    if (!v) throw notFound('Vessel')
    const stints = await db()
      .select({ a: crewAssignments, firstName: employees.firstName, lastName: employees.lastName, employeeNo: employees.employeeNo })
      .from(crewAssignments)
      .innerJoin(employees, eq(employees.id, crewAssignments.employeeId))
      .where(eq(crewAssignments.vesselId, id))
      .orderBy(desc(crewAssignments.embarkDate))
    return { vessel: v, stints: stints.map((s) => stintView(s.a, { employeeName: `${s.firstName} ${s.lastName}`, employeeNo: s.employeeNo, vesselName: v.name })) }
  }),
)

/* ------------------------------ Crew assignments ------------------------------ */

const stintView = (a: typeof crewAssignments.$inferSelect, extra: { employeeName?: string; employeeNo?: string; vesselName?: string }) => ({
  id: a.id,
  employeeId: a.employeeId,
  vesselId: a.vesselId,
  rank: a.rank,
  embarkDate: a.embarkDate,
  embarkPort: a.embarkPort,
  disembarkDate: a.disembarkDate ?? undefined,
  disembarkPort: a.disembarkPort,
  disembarkReason: a.disembarkReason ?? undefined,
  remarks: a.remarks,
  days: stintDays(a),
  aboard: !a.disembarkDate,
  ...extra,
})

const stintSchema = z
  .object({
    employeeId: z.uuid(),
    vesselId: z.uuid(),
    rank: z.string().trim().min(2).max(60),
    embarkDate: isoDay,
    embarkPort: z.string().trim().max(80).default(''),
    disembarkDate: isoDay.nullable().default(null),
    disembarkPort: z.string().trim().max(80).default(''),
    disembarkReason: z.enum(disembarkReasons).nullable().default(null),
    remarks: z.string().trim().max(500).default(''),
  })
  .refine((v) => !v.disembarkDate || v.disembarkReason, { message: 'Give the reason for disembarking', path: ['disembarkReason'] })

/** All stints, or one employee's / one vessel's sea service (`?employeeId=` / `?vesselId=`) */
shippingRouter.get(
  '/crew',
  handler(async (req) => {
    const employeeId = typeof req.query.employeeId === 'string' ? uuid(req.query.employeeId, 'Employee') : undefined
    const aboardOnly = req.query.aboard === 'true'
    const rows = await db()
      .select({ a: crewAssignments, firstName: employees.firstName, lastName: employees.lastName, employeeNo: employees.employeeNo, vesselName: vessels.name })
      .from(crewAssignments)
      .innerJoin(employees, eq(employees.id, crewAssignments.employeeId))
      .innerJoin(vessels, eq(vessels.id, crewAssignments.vesselId))
      .where(and(employeeId ? eq(crewAssignments.employeeId, employeeId) : undefined, aboardOnly ? isNull(crewAssignments.disembarkDate) : undefined))
      .orderBy(desc(crewAssignments.embarkDate))
      .limit(2000)
    return rows.map((r) => stintView(r.a, { employeeName: `${r.firstName} ${r.lastName}`, employeeNo: r.employeeNo, vesselName: r.vesselName }))
  }),
)

async function saveStint(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(stintSchema, req.body)
  return db().transaction(async (tx) => {
    const [[e], [v]] = await Promise.all([
      tx.select().from(employees).where(eq(employees.id, input.employeeId)),
      tx.select().from(vessels).where(eq(vessels.id, input.vesselId)),
    ])
    if (!e) throw notFound('Employee')
    if (!v) throw notFound('Vessel')
    if (input.embarkDate < e.hireDate) throw badRequest('Embarkation is before the employee was hired')
    await assertNoOverlap({ id, ...input }, tx)
    const values = { ...input, createdById: auth(req).userId }
    const [a] = id
      ? await tx.update(crewAssignments).set(input).where(eq(crewAssignments.id, id)).returning()
      : await tx.insert(crewAssignments).values(values).returning()
    if (!a) throw notFound('Crew record')
    await audit(req, id ? 'Updated crew record' : 'Recorded embarkation', `${e.firstName} ${e.lastName} · ${v.name} · ${input.embarkDate}`, tx)
    return stintView(a, { employeeName: `${e.firstName} ${e.lastName}`, employeeNo: e.employeeNo, vesselName: v.name })
  })
}

shippingRouter.post(
  '/crew',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const s = await saveStint(req)
    res.status(201)
    return s
  }),
)
shippingRouter.put(
  '/crew/:id',
  requirePermission('employees.manage'),
  handler((req) => saveStint(req, uuid(req.params.id, 'Crew record'))),
)

shippingRouter.delete(
  '/crew/:id',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const [gone] = await db()
      .delete(crewAssignments)
      .where(eq(crewAssignments.id, uuid(req.params.id, 'Crew record')))
      .returning()
    if (!gone) throw notFound('Crew record')
    await audit(req, 'Deleted crew record', `${gone.embarkDate} · ${gone.rank}`)
    res.status(204).end()
  }),
)

/** Disembark a seafarer who is aboard (optionally transferring them straight to another vessel the same day) */
shippingRouter.post(
  '/crew/:id/disembark',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Crew record')
    const input = parse(
      z.object({
        date: isoDay,
        port: z.string().trim().max(80).default(''),
        reason: z.enum(disembarkReasons),
        remarks: z.string().trim().max(500).optional(),
        transferTo: z.object({ vesselId: z.uuid(), rank: z.string().trim().min(2).max(60).optional() }).optional(),
      }),
      req.body,
    )
    return db().transaction(async (tx) => {
      const [a] = await tx.select().from(crewAssignments).where(eq(crewAssignments.id, id)).for('update')
      if (!a) throw notFound('Crew record')
      if (a.disembarkDate) throw conflict('Already disembarked')
      if (input.date < a.embarkDate) throw badRequest('Disembarkation can’t be before embarkation')
      if (input.transferTo?.vesselId === a.vesselId) throw badRequest('Transfer to a different vessel')
      const reason = input.transferTo ? 'transfer' : input.reason
      const [closed] = await tx
        .update(crewAssignments)
        .set({ disembarkDate: input.date, disembarkPort: input.port, disembarkReason: reason, ...(input.remarks !== undefined ? { remarks: input.remarks } : {}) })
        .where(eq(crewAssignments.id, id))
        .returning()
      let next: typeof closed | undefined
      if (input.transferTo) {
        const [v] = await tx.select().from(vessels).where(eq(vessels.id, input.transferTo.vesselId))
        if (!v) throw notFound('Vessel')
        const stint = { employeeId: a.employeeId, embarkDate: input.date, disembarkDate: null }
        await assertNoOverlap(stint, tx)
        ;[next] = await tx
          .insert(crewAssignments)
          .values({ ...stint, vesselId: v.id, rank: input.transferTo.rank ?? a.rank, embarkPort: input.port, createdById: auth(req).userId })
          .returning()
      }
      const [e] = await tx.select({ firstName: employees.firstName, lastName: employees.lastName }).from(employees).where(eq(employees.id, a.employeeId))
      await audit(req, input.transferTo ? 'Transferred crew' : 'Recorded disembarkation', `${e?.firstName} ${e?.lastName} · ${input.date}`, tx)
      return { closed: stintView(closed, {}), next: next ? stintView(next, {}) : undefined }
    })
  }),
)

/* ---------------------------------- Cadets ---------------------------------- */

const cadetSchema = z.object({
  firstName: z.string().trim().min(1).max(60),
  middleName: z.string().trim().max(60).default(''),
  lastName: z.string().trim().min(1).max(60),
  email: z.union([z.email(), z.literal('')]).default(''),
  phone: z.string().trim().max(30).default(''),
  birthday: isoDay.nullable().default(null),
  school: z.string().trim().max(120).default(''),
  course: z.enum(['bsmt', 'bsmare', 'other']).default('bsmt'),
  batch: z.string().trim().max(40).default(''),
  vesselId: z.uuid().nullable().default(null),
  embarkDate: isoDay.nullable().default(null),
  disembarkDate: isoDay.nullable().default(null),
  requiredSeaDays: z.number().int().min(1).max(1000).default(365),
  evaluation: z.string().trim().max(4000).default(''),
  employeeId: z.uuid().nullable().default(null),
  remarks: z.string().trim().max(1000).default(''),
})

const cadetView = async (c: typeof cadets.$inferSelect) => {
  const [v] = c.vesselId ? await db().select({ name: vessels.name }).from(vessels).where(eq(vessels.id, c.vesselId)) : []
  const seaDays = c.embarkDate ? stintDays({ embarkDate: c.embarkDate, disembarkDate: c.disembarkDate }) : 0
  return {
    ...c,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    vesselName: v?.name,
    seaDays,
    seaProgress: Math.min(100, Math.round((seaDays / c.requiredSeaDays) * 100)),
  }
}

shippingRouter.get(
  '/cadets',
  handler(async () => Promise.all((await db().select().from(cadets).orderBy(asc(cadets.lastName))).map(cadetView))),
)

async function saveCadet(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(cadetSchema, req.body)
  if (input.embarkDate && input.disembarkDate && input.disembarkDate < input.embarkDate) throw badRequest('Disembarkation can’t be before embarkation')
  const a = auth(req)
  const [c] = id
    ? await db().update(cadets).set(input).where(eq(cadets.id, id)).returning()
    : await db()
        .insert(cadets)
        .values({ ...input, stageHistory: [{ stage: 'applicant', date: manilaDate(), note: 'Application received', by: a.name }] })
        .returning()
  if (!c) throw notFound('Cadet')
  await audit(req, id ? 'Updated cadet' : 'Added cadet', `${c.firstName} ${c.lastName}`)
  return cadetView(c)
}

shippingRouter.post(
  '/cadets',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const c = await saveCadet(req)
    res.status(201)
    return c
  }),
)
shippingRouter.put(
  '/cadets/:id',
  requirePermission('employees.manage'),
  handler((req) => saveCadet(req, uuid(req.params.id, 'Cadet'))),
)

/** Move a cadet to another stage of the lifecycle; each move is kept in the stage history */
const nextStages: Record<(typeof cadetStages)[number], (typeof cadetStages)[number][]> = {
  applicant: ['screening', 'dropped'],
  screening: ['accepted', 'dropped'],
  accepted: ['onboard', 'dropped'],
  onboard: ['completed', 'dropped'],
  completed: ['hired', 'dropped'],
  hired: [],
  dropped: ['applicant'],
}

shippingRouter.post(
  '/cadets/:id/stage',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Cadet')
    const input = parse(z.object({ stage: z.enum(cadetStages), note: z.string().trim().max(500).default(''), date: isoDay.optional() }), req.body)
    const a = auth(req)
    const [c] = await db().select().from(cadets).where(eq(cadets.id, id))
    if (!c) throw notFound('Cadet')
    if (!nextStages[c.stage].includes(input.stage)) throw conflict(`A cadet can’t go from ${c.stage} to ${input.stage}`)
    const date = input.date ?? manilaDate()
    if (input.stage === 'onboard' && !(c.vesselId && c.embarkDate)) throw badRequest('Set the vessel and embarkation date first')
    if (input.stage === 'completed') {
      const days = c.embarkDate ? stintDays({ embarkDate: c.embarkDate, disembarkDate: c.disembarkDate ?? date }) : 0
      if (days < c.requiredSeaDays && !input.note) throw badRequest(`Only ${days} of ${c.requiredSeaDays} sea days — add a note to complete anyway`)
    }
    if (input.stage === 'hired' && !c.employeeId) throw badRequest('Add the cadet as an employee first, then link the 201 file')
    const [u] = await db()
      .update(cadets)
      .set({
        stage: input.stage,
        stageHistory: [...c.stageHistory, { stage: input.stage, date, note: input.note, by: a.name }],
        ...(input.stage === 'completed' && !c.disembarkDate ? { disembarkDate: date } : {}),
      })
      .where(eq(cadets.id, id))
      .returning()
    await audit(req, `Cadet moved to ${input.stage}`, `${c.firstName} ${c.lastName}`)
    return cadetView(u)
  }),
)

/* ------------------------------ License expiry ------------------------------ */

/** Licenses expired or expiring within `days` (default 90). Opening it also sends any due alerts. */
shippingRouter.get(
  '/licenses',
  handler(async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(0).max(3650).default(90) }), req.query)
    await runLicenseAlerts()
    return licenses(days)
  }),
)
