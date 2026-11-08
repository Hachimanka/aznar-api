import { z } from 'zod'
import { isoDay } from '../lib/http.js'
import { money } from '../lib/money.js'
import type { Employee, EmployeeRecordKind } from '../db/schema.js'

/** Optional calendar day: 'yyyy-MM-dd' or '' (not known). */
const day = z.union([isoDay, z.literal('')]).default('')
const req = (max = 200) => z.string().trim().min(1, 'Required').max(max)
const opt = (max = 200) => z.string().trim().max(max).default('')
const remarks = opt(1000)

/** What each kind of 201-file record holds. Unknown keys are dropped. */
export const recordSchemas = {
  child: z.object({ name: req(120), birthDate: day, gender: z.enum(['', 'male', 'female']).default(''), remarks }),
  education: z.object({
    level: z.enum(['high_school', 'senior_high', 'vocational', 'college', 'post_graduate']),
    school: req(),
    course: opt(),
    yearGraduated: z.union([z.string().regex(/^\d{4}$/, 'Use a 4-digit year'), z.literal('')]).default(''),
    honors: opt(),
  }),
  employment_history: z.object({ employer: req(), position: opt(), startDate: day, endDate: day, reasonForLeaving: opt(500) }),
  training: z.object({ title: req(), provider: opt(), startDate: day, endDate: day, hours: z.number().min(0).max(10000).nullable().default(null), remarks }),
  certification: z.object({ name: req(), number: opt(80), issuedBy: opt(), issueDate: day, expiryDate: day, remarks }),
  medical: z.object({
    examDate: isoDay,
    type: req(80),
    result: z.enum(['fit', 'fit_with_restrictions', 'unfit', 'pending']),
    clinic: opt(),
    remarks,
  }),
  appraisal: z.object({ period: req(80), reviewDate: day, rating: z.number().min(1).max(5).nullable().default(null), reviewer: opt(120), remarks }),
  disciplinary: z.object({
    date: isoDay,
    offense: req(300),
    action: z.enum(['verbal_warning', 'written_warning', 'final_warning', 'suspension', 'termination', 'other']),
    suspensionDays: z.number().int().min(0).max(365).nullable().default(null),
    remarks,
  }),
  asset: z.object({ name: req(), assetTag: opt(80), serialNo: opt(80), dateIssued: day, dateReturned: day, condition: opt(80), remarks }),
  movement: z.object({
    effectiveDate: isoDay,
    type: z.enum(['hire', 'promotion', 'position_change', 'transfer', 'salary_adjustment', 'status_change', 'separation', 'other']),
    details: req(1000),
    remarks,
  }),
} satisfies Record<EmployeeRecordKind, z.ZodType>

export const recordLabels: Record<EmployeeRecordKind, string> = {
  child: 'child',
  education: 'education',
  employment_history: 'employment history',
  training: 'training',
  certification: 'certification / license',
  medical: 'medical result',
  appraisal: 'performance appraisal',
  disciplinary: 'disciplinary action',
  asset: 'assigned asset',
  movement: 'movement',
}

/** Employee fields whose changes are written to the movement history. */
type Tracked = Pick<Employee, 'position' | 'department' | 'employmentType' | 'status' | 'monthlyBasic' | 'payBasis' | 'level'>

const trackedLabels: Record<keyof Tracked, string> = {
  position: 'Position',
  department: 'Department',
  level: 'Level',
  employmentType: 'Employment type',
  payBasis: 'Pay basis',
  status: 'Status',
  monthlyBasic: 'Monthly basic',
}

const show = (field: keyof Tracked, v: string) => (field === 'monthlyBasic' ? `₱${money(v)}` : v || '—')

/**
 * The movement entry for an employee update, or null when nothing tracked changed.
 * The type follows the most significant change: separation > transfer > position > salary > status.
 */
export function movementFor(before: Tracked, after: Tracked) {
  const changed = (Object.keys(trackedLabels) as (keyof Tracked)[]).filter((f) =>
    f === 'monthlyBasic' ? money(before[f]) !== money(after[f]) : before[f] !== after[f],
  )
  if (!changed.length) return null
  const has = (f: keyof Tracked) => changed.includes(f)
  const type =
    has('status') && after.status === 'resigned'
      ? 'separation'
      : has('department')
        ? 'transfer'
        : has('position') || has('level')
          ? 'position_change'
          : has('monthlyBasic')
            ? 'salary_adjustment'
            : 'status_change'
  const details = changed.map((f) => `${trackedLabels[f]}: ${show(f, before[f])} → ${show(f, after[f])}`).join('; ')
  return { type, details } as const
}
