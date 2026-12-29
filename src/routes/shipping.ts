import { Router } from 'express'
import { and, asc, desc, eq, inArray, isNull, ne } from 'drizzle-orm'
import { z } from 'zod'
import { db, type Exec } from '../db/index.js'
import { cadetStages, cadets, crewAssignments, crewRotations, disembarkReasons, employeeRecords, employees, vessels, vesselTypes } from '../db/schema.js'
import { badRequest, conflict, handler, isoDay, notFound, parse, uuid } from '../lib/http.js'
import { manilaDate } from '../lib/dates.js'
import { auth, requirePermission } from '../middleware/auth.js'
import { audit } from '../services/core.js'
import { assertNoOverlap, currentCrew, licenses, runLicenseAlerts, stintDays } from '../services/shipping.js'
import { assertEmployeesIn, assertVesselIn } from '../middleware/company.js'
import { companyOf } from '../lib/company.js'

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
  handler(async (req) => {
    const company = companyOf(req)
    const [list, aboard] = await Promise.all([db().select().from(vessels).where(eq(vessels.company, company)).orderBy(asc(vessels.name)), currentCrew(company)])
    return list.map((v) => ({ ...v, createdAt: undefined, updatedAt: undefined, aboard: aboard.filter((c) => c.a.vesselId === v.id).length }))
  }),
)

async function saveVessel(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(vesselSchema, req.body)
  const company = companyOf(req)
  const dup = await db().select({ id: vessels.id }).from(vessels).where(eq(vessels.name, input.name))
  if (dup.some((d) => d.id !== id)) throw conflict(`There’s already a vessel named ${input.name}`)
  const [before] = id ? await db().select({ name: vessels.name }).from(vessels).where(and(eq(vessels.id, id), eq(vessels.company, company))) : []
  const [v] = id
    ? await db().update(vessels).set(input).where(and(eq(vessels.id, id), eq(vessels.company, company))).returning()
    : await db()
        .insert(vessels)
        .values({ ...input, company })
        .returning()
  if (!v) throw notFound('Vessel')
  if (before && before.name !== v.name) {
    await db().update(employees).set({ department: v.name }).where(and(eq(employees.company, company), eq(employees.department, before.name)))
  }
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

/** Impact summary shown in the Delete Vessel confirmation modal before deleting a vessel. */
shippingRouter.get(
  '/vessels/:id/delete-preview',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Vessel')
    const company = companyOf(req)
    const [v] = await db().select().from(vessels).where(and(eq(vessels.id, id), eq(vessels.company, company)))
    if (!v) throw notFound('Vessel')

    const [stints, deptEmps, rotations, assignedCadets] = await Promise.all([
      db()
        .select({ a: crewAssignments, firstName: employees.firstName, lastName: employees.lastName, employeeNo: employees.employeeNo })
        .from(crewAssignments)
        .innerJoin(employees, eq(employees.id, crewAssignments.employeeId))
        .where(eq(crewAssignments.vesselId, id))
        .orderBy(desc(crewAssignments.embarkDate)),
      db()
        .select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, employeeNo: employees.employeeNo, position: employees.position })
        .from(employees)
        .where(and(eq(employees.company, company), eq(employees.department, v.name), ne(employees.status, 'resigned'))),
      db().select({ status: crewRotations.status }).from(crewRotations).where(eq(crewRotations.vesselId, id)),
      db().select({ id: cadets.id }).from(cadets).where(eq(cadets.vesselId, id)),
    ])

    const aboard = stints
      .filter((s) => !s.a.disembarkDate)
      .map((s) => ({
        stintId: s.a.id,
        employeeId: s.a.employeeId,
        employeeName: `${s.firstName} ${s.lastName}`,
        employeeNo: s.employeeNo,
        rank: s.a.rank,
        embarkDate: s.a.embarkDate,
      }))
    const aboardIds = new Set(aboard.map((a) => a.employeeId))

    return {
      vessel: { id: v.id, name: v.name, status: v.status },
      aboard,
      employeesInDepartment: deptEmps.map((e) => ({
        id: e.id,
        fullName: `${e.firstName} ${e.lastName}`,
        employeeNo: e.employeeNo,
        position: e.position,
        aboardThisVessel: aboardIds.has(e.id),
      })),
      pastStintsCount: stints.filter((s) => !!s.a.disembarkDate).length,
      plannedRotationsCount: rotations.filter((r) => r.status === 'planned').length,
      completedRotationsCount: rotations.filter((r) => r.status === 'completed').length,
      cadetsCount: assignedCadets.length,
    }
  }),
)

const deleteVesselSchema = z.object({
  crewAction: z.enum(['transfer', 'disembark']).default('disembark'),
  targetVesselId: z.uuid().optional(),
  fallbackDepartment: z.string().trim().min(2).max(100).optional(),
  force: z.boolean().default(false),
})

/**
 * Permanently delete a vessel with explicit handling for any crew aboard and employees assigned to it.
 * - `crewAction: 'transfer'` moves active crew stints to `targetVesselId` and updates affected employees' department.
 * - `crewAction: 'disembark'` removes active stints on this vessel and reassigns employees in its department to `fallbackDepartment`.
 * - Past stints and rotations tied to the deleted vessel are removed; assigned cadets are detached (`vesselId = null`).
 */
shippingRouter.delete(
  '/vessels/:id',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Vessel')
    const company = companyOf(req)
    const input = parse(deleteVesselSchema, req.body ?? {})
    const today = manilaDate()

    return db().transaction(async (tx) => {
      const [v] = await tx
        .select()
        .from(vessels)
        .where(and(eq(vessels.id, id), eq(vessels.company, company)))
        .for('update')
      if (!v) throw notFound('Vessel')

      const [allStints, deptEmps, rotations, assignedCadets] = await Promise.all([
        tx.select().from(crewAssignments).where(eq(crewAssignments.vesselId, id)),
        tx
          .select({ id: employees.id, department: employees.department })
          .from(employees)
          .where(and(eq(employees.company, company), eq(employees.department, v.name), ne(employees.status, 'resigned'))),
        tx.select({ id: crewRotations.id }).from(crewRotations).where(eq(crewRotations.vesselId, id)),
        tx.select({ id: cadets.id }).from(cadets).where(eq(cadets.vesselId, id)),
      ])

      const activeStints = allStints.filter((s) => !s.disembarkDate)
      const pastStintsCount = allStints.length - activeStints.length
      const hasImpact = activeStints.length > 0 || pastStintsCount > 0 || deptEmps.length > 0 || rotations.length > 0 || assignedCadets.length > 0

      if (hasImpact && !input.force) {
        throw conflict('This vessel has assigned crew, employees, rotations, or sea-service records. Confirm deletion and choose how to handle affected crew.')
      }

      let transferredCrew = 0
      let disembarkedCrew = 0
      let reassignedEmployees = 0
      let summaryDetail = 'no crew or records affected'

      if (activeStints.length > 0 || deptEmps.length > 0) {
        if (input.crewAction === 'transfer') {
          if (!input.targetVesselId) throw badRequest('Choose a target vessel to transfer crew to')
          if (input.targetVesselId === v.id) throw badRequest('Choose a different vessel to transfer crew to')
          const [target] = await tx
            .select()
            .from(vessels)
            .where(and(eq(vessels.id, input.targetVesselId), eq(vessels.company, company)))
          if (!target) throw notFound('Target vessel')
          if (target.status === 'sold') throw badRequest('Cannot transfer crew to a sold vessel')

          for (const stint of activeStints) {
            const note = stint.remarks ? `${stint.remarks} · Transferred from ${v.name}` : `Transferred from ${v.name}`
            await tx
              .update(crewAssignments)
              .set({ vesselId: target.id, remarks: note.slice(0, 500) })
              .where(eq(crewAssignments.id, stint.id))
          }
          transferredCrew = activeStints.length

          const affectedIds = [...new Set([...activeStints.map((s) => s.employeeId), ...deptEmps.map((e) => e.id)])]
          if (affectedIds.length > 0) {
            await tx.update(employees).set({ department: target.name }).where(inArray(employees.id, affectedIds))
            await tx.insert(employeeRecords).values(
              affectedIds.map((employeeId) => ({
                employeeId,
                kind: 'movement' as const,
                auto: true,
                createdById: auth(req).userId,
                data: {
                  effectiveDate: today,
                  type: 'transfer',
                  details: `Transferred from ${v.name} to ${target.name} (vessel deleted)`,
                  remarks: '',
                },
              })),
            )
            reassignedEmployees = affectedIds.length
          }
          summaryDetail = `transferred ${transferredCrew} crew / ${reassignedEmployees} employee(s) to ${target.name}`
        } else {
          disembarkedCrew = activeStints.length
          if (deptEmps.length > 0) {
            if (!input.fallbackDepartment) throw badRequest('Choose a department to reassign employees to')
            if (input.fallbackDepartment === v.name) throw badRequest('Choose a different department than the vessel being deleted')
            const deptIds = deptEmps.map((e) => e.id)
            await tx.update(employees).set({ department: input.fallbackDepartment }).where(inArray(employees.id, deptIds))
            await tx.insert(employeeRecords).values(
              deptIds.map((employeeId) => ({
                employeeId,
                kind: 'movement' as const,
                auto: true,
                createdById: auth(req).userId,
                data: {
                  effectiveDate: today,
                  type: 'transfer',
                  details: `Reassigned from ${v.name} to ${input.fallbackDepartment} (vessel deleted)`,
                  remarks: '',
                },
              })),
            )
            reassignedEmployees = deptIds.length
          }
          summaryDetail = `disembarked ${disembarkedCrew} crew${reassignedEmployees ? `, reassigned ${reassignedEmployees} employee(s) to ${input.fallbackDepartment}` : ''}`
        }
      }

      if (rotations.length > 0) {
        await tx.delete(crewRotations).where(eq(crewRotations.vesselId, id))
      }
      // Remove any stints still pointing at this vessel (past stints, plus active stints when disembarking)
      await tx.delete(crewAssignments).where(eq(crewAssignments.vesselId, id))
      if (assignedCadets.length > 0) {
        await tx.update(cadets).set({ vesselId: null }).where(eq(cadets.vesselId, id))
      }
      await tx.delete(vessels).where(eq(vessels.id, id))

      await audit(req, 'Deleted vessel', `${v.name} (${summaryDetail})`, tx)
      return {
        deleted: v.name,
        crewAction: input.crewAction,
        transferredCrew,
        disembarkedCrew,
        reassignedEmployees,
        removedPastStints: pastStintsCount,
        removedRotations: rotations.length,
        detachedCadets: assignedCadets.length,
      }
    })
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
      .where(and(eq(employees.company, companyOf(req)), employeeId ? eq(crewAssignments.employeeId, employeeId) : undefined, aboardOnly ? isNull(crewAssignments.disembarkDate) : undefined))
      .orderBy(desc(crewAssignments.embarkDate))
      .limit(2000)
    return rows.map((r) => stintView(r.a, { employeeName: `${r.firstName} ${r.lastName}`, employeeNo: r.employeeNo, vesselName: r.vesselName }))
  }),
)

async function saveStint(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(stintSchema, req.body)
  await assertEmployeesIn([input.employeeId], companyOf(req))
  await assertVesselIn(input.vesselId, companyOf(req))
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
    // Keep the employee's department synced to the vessel they are currently aboard
    if (!a.disembarkDate && e.department !== v.name) {
      await tx.update(employees).set({ department: v.name }).where(eq(employees.id, e.id))
    }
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
        const [v] = await tx
          .select()
          .from(vessels)
          .where(and(eq(vessels.id, input.transferTo.vesselId), eq(vessels.company, companyOf(req))))
        if (!v) throw notFound('Vessel')
        const stint = { employeeId: a.employeeId, embarkDate: input.date, disembarkDate: null }
        await assertNoOverlap(stint, tx)
        ;[next] = await tx
          .insert(crewAssignments)
          .values({ ...stint, vesselId: v.id, rank: input.transferTo.rank ?? a.rank, embarkPort: input.port, createdById: auth(req).userId })
          .returning()
        await tx.update(employees).set({ department: v.name }).where(eq(employees.id, a.employeeId))
      }
      const [e] = await tx.select({ firstName: employees.firstName, lastName: employees.lastName }).from(employees).where(eq(employees.id, a.employeeId))
      await audit(req, input.transferTo ? 'Transferred crew' : 'Recorded disembarkation', `${e?.firstName} ${e?.lastName} · ${input.date}`, tx)
      return { closed: stintView(closed, {}), next: next ? stintView(next, {}) : undefined }
    })
  }),
)

/* ------------------------------ Crew rotation plan ------------------------------ */

type RotationRow = typeof crewRotations.$inferSelect

/** Rotations with vessel, joining seafarer and the person being relieved filled in */
async function rotationViews(rows: RotationRow[], q: Exec = db()) {
  const empIds = [...new Set(rows.map((r) => r.joiningEmployeeId).filter((x): x is string => !!x))]
  const stintIds = [...new Set(rows.map((r) => r.relievesId).filter((x): x is string => !!x))]
  const vesselIds = [...new Set(rows.map((r) => r.vesselId))]
  const [emps, stints, vs] = await Promise.all([
    empIds.length
      ? q.select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, employeeNo: employees.employeeNo }).from(employees).where(inArray(employees.id, empIds))
      : [],
    stintIds.length
      ? q
          .select({ a: crewAssignments, firstName: employees.firstName, lastName: employees.lastName })
          .from(crewAssignments)
          .innerJoin(employees, eq(employees.id, crewAssignments.employeeId))
          .where(inArray(crewAssignments.id, stintIds))
      : [],
    vesselIds.length ? q.select({ id: vessels.id, name: vessels.name }).from(vessels).where(inArray(vessels.id, vesselIds)) : [],
  ])
  const today = manilaDate()
  return rows.map((r) => {
    const e = emps.find((x) => x.id === r.joiningEmployeeId)
    const s = stints.find((x) => x.a.id === r.relievesId)
    return {
      id: r.id,
      vesselId: r.vesselId,
      vesselName: vs.find((v) => v.id === r.vesselId)?.name,
      rank: r.rank,
      plannedDate: r.plannedDate,
      port: r.port,
      joiningEmployeeId: r.joiningEmployeeId ?? undefined,
      joiningName: e ? `${e.firstName} ${e.lastName}` : undefined,
      joiningNo: e?.employeeNo,
      relievesId: r.relievesId ?? undefined,
      relievesName: s ? `${s.firstName} ${s.lastName}` : undefined,
      relievesRank: s?.a.rank,
      relievesDaysAboard: s ? stintDays(s.a) : undefined,
      status: r.status,
      overdue: r.status === 'planned' && r.plannedDate < today,
      stintId: r.stintId ?? undefined,
      remarks: r.remarks,
    }
  })
}

const rotationSchema = z.object({
  vesselId: z.uuid(),
  rank: z.string().trim().min(2).max(60),
  plannedDate: isoDay,
  port: z.string().trim().max(80).default(''),
  joiningEmployeeId: z.uuid().nullable().default(null),
  relievesId: z.uuid().nullable().default(null),
  remarks: z.string().trim().max(500).default(''),
})

/** Planned crew changes, soonest first (`?status=planned|completed|cancelled|all`, default planned) */
shippingRouter.get(
  '/rotations',
  handler(async (req) => {
    const { status } = parse(z.object({ status: z.enum(['planned', 'completed', 'cancelled', 'all']).default('planned') }), req.query)
    const rows = await db()
      .select()
      .from(crewRotations)
      .where(
        and(
          inArray(crewRotations.vesselId, db().select({ id: vessels.id }).from(vessels).where(eq(vessels.company, companyOf(req)))),
          status === 'all' ? undefined : eq(crewRotations.status, status),
        ),
      )
      .orderBy(status === 'planned' ? asc(crewRotations.plannedDate) : desc(crewRotations.plannedDate))
      .limit(1000)
    return rotationViews(rows)
  }),
)

async function saveRotation(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(rotationSchema, req.body)
  const q = db()
  if (id) {
    const [cur] = await q.select().from(crewRotations).where(eq(crewRotations.id, id))
    if (!cur) throw notFound('Crew change')
    if (cur.status !== 'planned') throw conflict('Only a planned crew change can be edited')
  }
  const [v] = await q
    .select()
    .from(vessels)
    .where(and(eq(vessels.id, input.vesselId), eq(vessels.company, companyOf(req))))
  if (!v) throw notFound('Vessel')
  if (input.joiningEmployeeId) await assertEmployeesIn([input.joiningEmployeeId], companyOf(req))
  if (input.joiningEmployeeId) {
    const [e] = await q.select().from(employees).where(eq(employees.id, input.joiningEmployeeId))
    if (!e) throw notFound('Employee')
    if (e.status === 'resigned') throw badRequest(`${e.firstName} ${e.lastName} has left the company`)
    const busy = await q
      .select({ id: crewRotations.id })
      .from(crewRotations)
      .where(and(eq(crewRotations.joiningEmployeeId, input.joiningEmployeeId), eq(crewRotations.status, 'planned'), eq(crewRotations.plannedDate, input.plannedDate), id ? ne(crewRotations.id, id) : undefined))
    if (busy.length) throw conflict(`${e.firstName} ${e.lastName} is already lined up for another crew change that day`)
  }
  if (input.relievesId) {
    const [s] = await q.select().from(crewAssignments).where(eq(crewAssignments.id, input.relievesId))
    if (!s) throw notFound('Crew record')
    if (s.disembarkDate) throw badRequest('That seafarer has already disembarked')
    if (s.vesselId !== input.vesselId) throw badRequest('The person being relieved is aboard a different vessel')
    if (input.joiningEmployeeId === s.employeeId) throw badRequest('A seafarer can’t relieve themselves')
    if (input.plannedDate < s.embarkDate) throw badRequest('The crew change is before that seafarer embarked')
    const dup = await q
      .select({ id: crewRotations.id })
      .from(crewRotations)
      .where(and(eq(crewRotations.relievesId, input.relievesId), eq(crewRotations.status, 'planned'), id ? ne(crewRotations.id, id) : undefined))
    if (dup.length) throw conflict('A relief is already planned for that seafarer')
  }
  const [r] = id
    ? await q.update(crewRotations).set(input).where(eq(crewRotations.id, id)).returning()
    : await q.insert(crewRotations).values({ ...input, createdById: auth(req).userId }).returning()
  await audit(req, id ? 'Updated crew change' : 'Planned crew change', `${v.name} · ${input.rank} · ${input.plannedDate}`)
  return (await rotationViews([r]))[0]
}

shippingRouter.post(
  '/rotations',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const r = await saveRotation(req)
    res.status(201)
    return r
  }),
)
shippingRouter.put(
  '/rotations/:id',
  requirePermission('employees.manage'),
  handler((req) => saveRotation(req, uuid(req.params.id, 'Crew change'))),
)

/**
 * Carry out a planned crew change: the relieved seafarer disembarks (end of contract), and the joining seafarer embarks.
 * If the joiner is aboard another vessel, that stint is closed as a transfer the same day.
 */
shippingRouter.post(
  '/rotations/:id/complete',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Crew change')
    const input = parse(z.object({ date: isoDay.optional(), port: z.string().trim().max(80).optional() }), req.body ?? {})
    return db().transaction(async (tx) => {
      const [r] = await tx.select().from(crewRotations).where(eq(crewRotations.id, id)).for('update')
      if (!r) throw notFound('Crew change')
      if (r.status !== 'planned') throw conflict(`This crew change is already ${r.status}`)
      if (!r.joiningEmployeeId) throw badRequest('Line up who is joining first')
      const date = input.date ?? r.plannedDate
      const port = input.port ?? r.port
      if (date > manilaDate()) throw badRequest('A crew change can’t be completed before it happens')
      const [e] = await tx.select().from(employees).where(eq(employees.id, r.joiningEmployeeId))
      if (!e) throw notFound('Employee')
      if (date < e.hireDate) throw badRequest('Embarkation is before the employee was hired')

      if (r.relievesId) {
        const [s] = await tx.select().from(crewAssignments).where(eq(crewAssignments.id, r.relievesId)).for('update')
        if (s && !s.disembarkDate) {
          if (date < s.embarkDate) throw badRequest('Disembarkation can’t be before embarkation')
          await tx.update(crewAssignments).set({ disembarkDate: date, disembarkPort: port, disembarkReason: 'end_of_contract' }).where(eq(crewAssignments.id, s.id))
        }
      }
      // Joining from another vessel: close that stint as a transfer
      const [elsewhere] = await tx
        .select()
        .from(crewAssignments)
        .where(and(eq(crewAssignments.employeeId, e.id), isNull(crewAssignments.disembarkDate)))
      if (elsewhere) {
        if (elsewhere.vesselId === r.vesselId) throw conflict(`${e.firstName} ${e.lastName} is already aboard this vessel`)
        if (date < elsewhere.embarkDate) throw badRequest('The crew change is before their current embarkation')
        await tx.update(crewAssignments).set({ disembarkDate: date, disembarkPort: port, disembarkReason: 'transfer' }).where(eq(crewAssignments.id, elsewhere.id))
      }
      const stint = { employeeId: e.id, embarkDate: date, disembarkDate: null }
      await assertNoOverlap(stint, tx)
      const [a] = await tx
        .insert(crewAssignments)
        .values({ ...stint, vesselId: r.vesselId, rank: r.rank, embarkPort: port, remarks: r.remarks, createdById: auth(req).userId })
        .returning()
      const [v] = await tx.select({ name: vessels.name }).from(vessels).where(eq(vessels.id, r.vesselId))
      if (v && e.department !== v.name) {
        await tx.update(employees).set({ department: v.name }).where(eq(employees.id, e.id))
      }
      const [done] = await tx.update(crewRotations).set({ status: 'completed', plannedDate: date, port, stintId: a.id }).where(eq(crewRotations.id, id)).returning()
      await audit(req, 'Completed crew change', `${e.firstName} ${e.lastName} · ${r.rank} · ${date}`, tx)
      return (await rotationViews([done], tx))[0]
    })
  }),
)

shippingRouter.post(
  '/rotations/:id/cancel',
  requirePermission('employees.manage'),
  handler(async (req) => {
    const id = uuid(req.params.id, 'Crew change')
    const [r] = await db().select().from(crewRotations).where(eq(crewRotations.id, id))
    if (!r) throw notFound('Crew change')
    if (r.status !== 'planned') throw conflict(`This crew change is already ${r.status}`)
    const [u] = await db().update(crewRotations).set({ status: 'cancelled' }).where(eq(crewRotations.id, id)).returning()
    await audit(req, 'Cancelled crew change', `${r.rank} · ${r.plannedDate}`)
    return (await rotationViews([u]))[0]
  }),
)

shippingRouter.delete(
  '/rotations/:id',
  requirePermission('employees.manage'),
  handler(async (req, res) => {
    const id = uuid(req.params.id, 'Crew change')
    const [r] = await db().select().from(crewRotations).where(eq(crewRotations.id, id))
    if (!r) throw notFound('Crew change')
    if (r.status === 'completed') throw conflict('A completed crew change is part of the record; it can’t be deleted')
    await db().delete(crewRotations).where(eq(crewRotations.id, id))
    await audit(req, 'Deleted crew change', `${r.rank} · ${r.plannedDate}`)
    res.status(204).end()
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
  handler(async (req) => Promise.all((await db().select().from(cadets).where(eq(cadets.company, companyOf(req))).orderBy(asc(cadets.lastName))).map(cadetView))),
)

async function saveCadet(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(cadetSchema, req.body)
  if (input.embarkDate && input.disembarkDate && input.disembarkDate < input.embarkDate) throw badRequest('Disembarkation can’t be before embarkation')
  const a = auth(req)
  const company = companyOf(req)
  if (input.vesselId) await assertVesselIn(input.vesselId, company)
  if (input.employeeId) await assertEmployeesIn([input.employeeId], company)
  const [c] = id
    ? await db()
        .update(cadets)
        .set(input)
        .where(and(eq(cadets.id, id), eq(cadets.company, company)))
        .returning()
    : await db()
        .insert(cadets)
        .values({ ...input, company, stageHistory: [{ stage: 'applicant', date: manilaDate(), note: 'Application received', by: a.name }] })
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
    return licenses(days, companyOf(req))
  }),
)
