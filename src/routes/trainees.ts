import { companyOf } from '../lib/company.js'
import { Router } from 'express'
import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { traineeAttendance, traineeDayStatuses, traineeKinds, traineeStatuses, trainees } from '../db/schema.js'
import { badRequest, handler, isoDay, notFound, parse, uuid } from '../lib/http.js'
import { manilaDate } from '../lib/dates.js'
import { auth, requireAny, requirePermission } from '../middleware/auth.js'
import { audit } from '../services/core.js'
import { punchInstants } from '../services/attendance.js'

/**
 * Trainees: apprentices and interns / OJT students. Profile + HR-entered daily attendance only —
 * they never touch payroll or the employee DTR. Mounted under /apay.
 */
export const traineesRouter = Router()

const canView = requireAny('trainees.view', 'trainees.manage')
const canManage = requirePermission('trainees.manage')

const text = (max: number) => z.string().trim().max(max).default('')

const traineeSchema = z
  .object({
    kind: z.enum(traineeKinds),
    firstName: z.string().trim().min(1).max(60),
    middleName: text(60),
    lastName: z.string().trim().min(1).max(60),
    email: z.union([z.email(), z.literal('')]).default(''),
    phone: text(30),
    department: text(80),
    supervisor: text(80),
    startDate: isoDay,
    endDate: isoDay.nullable().default(null),
    status: z.enum(traineeStatuses).default('ongoing'),
    trade: text(120),
    agreementNo: text(60),
    school: text(160),
    course: text(120),
    coordinator: text(80),
    coordinatorContact: text(80),
    requiredHours: z.number().int().min(1).max(5000).nullable().default(null),
    remarks: text(1000),
  })
  .refine((t) => !t.endDate || t.endDate >= t.startDate, { message: 'The end date can’t be before the start date', path: ['endDate'] })

type TraineeRow = typeof trainees.$inferSelect
type Totals = { daysPresent: number; absences: number; excused: number; minutes: number; lastDate: string | null }
const noTotals: Totals = { daysPresent: 0, absences: 0, excused: 0, minutes: 0, lastDate: null }

const traineeView = (t: TraineeRow, s: Totals = noTotals) => {
  const hours = Math.round((s.minutes / 60) * 100) / 100
  return {
    ...t,
    fullName: [t.firstName, t.middleName, t.lastName].filter(Boolean).join(' '),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    daysPresent: s.daysPresent,
    absences: s.absences,
    excused: s.excused,
    hours,
    lastAttendance: s.lastDate,
    progress: t.requiredHours ? Math.min(100, Math.round((hours / t.requiredHours) * 100)) : null,
  }
}

async function totalsFor(ids: string[]) {
  if (!ids.length) return new Map<string, Totals>()
  const rows = await db()
    .select({
      traineeId: traineeAttendance.traineeId,
      present: sql<number>`count(*) filter (where ${traineeAttendance.status} = 'present')::int`,
      absent: sql<number>`count(*) filter (where ${traineeAttendance.status} = 'absent')::int`,
      excused: sql<number>`count(*) filter (where ${traineeAttendance.status} = 'excused')::int`,
      minutes: sql<number>`coalesce(sum(${traineeAttendance.minutes}), 0)::int`,
      lastDate: sql<string | null>`max(${traineeAttendance.date})::text`,
    })
    .from(traineeAttendance)
    .where(inArray(traineeAttendance.traineeId, ids))
    .groupBy(traineeAttendance.traineeId)
  return new Map(
    rows.map((r) => [r.traineeId, { daysPresent: Number(r.present), absences: Number(r.absent), excused: Number(r.excused), minutes: Number(r.minutes), lastDate: r.lastDate }]),
  )
}

async function findTrainee(id: string) {
  const [t] = await db().select().from(trainees).where(eq(trainees.id, id))
  if (!t) throw notFound('Trainee')
  return t
}

traineesRouter.get(
  '/trainees',
  canView,
  handler(async (req) => {
    const { kind } = parse(z.object({ kind: z.enum(traineeKinds).optional() }), req.query)
    const list = await db()
      .select()
      .from(trainees)
      .where(and(eq(trainees.company, companyOf(req)), kind ? eq(trainees.kind, kind) : undefined))
      .orderBy(asc(trainees.lastName), asc(trainees.firstName))
    const totals = await totalsFor(list.map((t) => t.id))
    return list.map((t) => traineeView(t, totals.get(t.id)))
  }),
)

traineesRouter.get(
  '/trainees/:id',
  canView,
  handler(async (req) => {
    const t = await findTrainee(uuid(req.params.id, 'Trainee'))
    return traineeView(t, (await totalsFor([t.id])).get(t.id))
  }),
)

async function saveTrainee(req: Parameters<typeof auth>[0], id?: string) {
  const input = parse(traineeSchema, req.body)
  // Only the fields for this kind are kept, so switching kind doesn't leave stale details behind
  const clean =
    input.kind === 'apprentice'
      ? { ...input, school: '', course: '', coordinator: '', coordinatorContact: '' }
      : { ...input, trade: '', agreementNo: '' }
  const [t] = id
    ? await db().update(trainees).set(clean).where(eq(trainees.id, id)).returning()
    : await db()
        .insert(trainees)
        .values({ ...clean, company: companyOf(req) })
        .returning()
  if (!t) throw notFound('Trainee')
  await audit(req, id ? 'Updated trainee' : 'Added trainee', `${t.firstName} ${t.lastName} (${t.kind === 'ojt' ? 'OJT' : 'Apprentice'})`)
  return traineeView(t, (await totalsFor([t.id])).get(t.id))
}

traineesRouter.post(
  '/trainees',
  canManage,
  handler(async (req, res) => {
    const t = await saveTrainee(req)
    res.status(201)
    return t
  }),
)

traineesRouter.put(
  '/trainees/:id',
  canManage,
  handler((req) => saveTrainee(req, uuid(req.params.id, 'Trainee'))),
)

traineesRouter.delete(
  '/trainees/:id',
  canManage,
  handler(async (req, res) => {
    const t = await findTrainee(uuid(req.params.id, 'Trainee'))
    await db().delete(trainees).where(eq(trainees.id, t.id))
    await audit(req, 'Removed trainee', `${t.firstName} ${t.lastName}`)
    res.status(204).end()
  }),
)

/* -------------------------------- Attendance -------------------------------- */

const attendanceView = (r: typeof traineeAttendance.$inferSelect) => ({
  id: r.id,
  date: r.date,
  status: r.status,
  timeIn: r.timeIn,
  breakOut: r.breakOut,
  breakIn: r.breakIn,
  timeOut: r.timeOut,
  minutes: r.minutes,
  remarks: r.remarks,
})

traineesRouter.get(
  '/trainees/:id/attendance',
  canView,
  handler(async (req) => {
    const t = await findTrainee(uuid(req.params.id, 'Trainee'))
    const { from, to } = parse(z.object({ from: isoDay.optional(), to: isoDay.optional() }), req.query)
    const rows = await db()
      .select()
      .from(traineeAttendance)
      .where(
        and(
          eq(traineeAttendance.traineeId, t.id),
          from ? gte(traineeAttendance.date, from) : undefined,
          to ? lte(traineeAttendance.date, to) : undefined,
        ),
      )
      .orderBy(asc(traineeAttendance.date))
    return rows.map(attendanceView)
  }),
)

const clock = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour)')
  .nullable()
  .default(null)

const attendanceSchema = z.object({
  rows: z
    .array(
      z.object({
        date: isoDay,
        status: z.enum(traineeDayStatuses).default('present'),
        timeIn: clock,
        breakOut: clock,
        breakIn: clock,
        timeOut: clock,
        remarks: text(300),
      }),
    )
    .min(1)
    .max(1000),
})

/** Minutes rendered: time in → time out, less the break. No time out yet = 0. */
export function renderedMinutes(date: string, p: { timeIn: string | null; breakOut: string | null; breakIn: string | null; timeOut: string | null }) {
  const t = punchInstants(date, p)
  if (!t.ok) return t
  const v = t.value
  if (!v.timeIn || !v.timeOut) return { ok: true as const, minutes: 0 }
  const brk = v.breakOut && v.breakIn ? v.breakIn.getTime() - v.breakOut.getTime() : 0
  return { ok: true as const, minutes: Math.max(0, Math.round((v.timeOut.getTime() - v.timeIn.getTime() - brk) / 60000)) }
}

/**
 * HR types or uploads days for one trainee (upsert by date). A present day with no times and no remarks clears
 * that day. Absent/excused days keep no times.
 */
traineesRouter.put(
  '/trainees/:id/attendance',
  canManage,
  handler(async (req) => {
    const t = await findTrainee(uuid(req.params.id, 'Trainee'))
    const { rows } = parse(attendanceSchema, req.body)
    const today = manilaDate()
    const problems: string[] = []
    const seen = new Set<string>()
    const prepared = rows.map((r) => {
      if (seen.has(r.date)) problems.push(`${r.date}: the date appears more than once`)
      seen.add(r.date)
      if (r.date > today) problems.push(`${r.date}: attendance can’t be entered for future days`)
      if (r.date < t.startDate) problems.push(`${r.date}: before the trainee’s start date (${t.startDate})`)
      const punches =
        r.status === 'present'
          ? { timeIn: r.timeIn, breakOut: r.breakOut, breakIn: r.breakIn, timeOut: r.timeOut }
          : { timeIn: null, breakOut: null, breakIn: null, timeOut: null }
      const m = renderedMinutes(r.date, punches)
      if (!m.ok) problems.push(`${r.date}: ${m.error}`)
      const blank = r.status === 'present' && !punches.timeIn && !r.remarks
      return { ...r, ...punches, minutes: m.ok ? m.minutes : 0, blank }
    })
    if (problems.length) throw badRequest([...new Set(problems)].slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''))

    let saved = 0
    let cleared = 0
    await db().transaction(async (tx) => {
      for (const r of prepared) {
        if (r.blank) {
          const gone = await tx
            .delete(traineeAttendance)
            .where(and(eq(traineeAttendance.traineeId, t.id), eq(traineeAttendance.date, r.date)))
            .returning({ id: traineeAttendance.id })
          cleared += gone.length
          continue
        }
        const values = {
          status: r.status,
          timeIn: r.timeIn,
          breakOut: r.breakOut,
          breakIn: r.breakIn,
          timeOut: r.timeOut,
          minutes: r.minutes,
          remarks: r.remarks,
        }
        await tx
          .insert(traineeAttendance)
          .values({ traineeId: t.id, date: r.date, ...values })
          .onConflictDoUpdate({ target: [traineeAttendance.traineeId, traineeAttendance.date], set: values })
        saved++
      }
    })
    await audit(req, 'Updated trainee attendance', `${t.firstName} ${t.lastName} · ${saved} day(s) saved${cleared ? `, ${cleared} cleared` : ''}`)
    return { saved, cleared }
  }),
)

traineesRouter.delete(
  '/trainees/:id/attendance/:date',
  canManage,
  handler(async (req, res) => {
    const t = await findTrainee(uuid(req.params.id, 'Trainee'))
    const date = parse(isoDay, req.params.date)
    const gone = await db()
      .delete(traineeAttendance)
      .where(and(eq(traineeAttendance.traineeId, t.id), eq(traineeAttendance.date, date)))
      .returning({ id: traineeAttendance.id })
    if (!gone.length) throw notFound('Attendance day')
    await audit(req, 'Removed trainee attendance', `${t.firstName} ${t.lastName} · ${date}`)
    res.status(204).end()
  }),
)
