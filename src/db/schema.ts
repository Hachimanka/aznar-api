import { sql } from 'drizzle-orm'
import { boolean, date, index, integer, jsonb, numeric, pgTable, real, text, timestamp, uniqueIndex, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core'

/**
 * Supabase (PostgreSQL) schema.
 * - Money is numeric(12,2); the driver returns it as a string like "24500.00" (never a float).
 * - Calendar days are `date` columns returned as 'yyyy-MM-dd'; instants are timestamptz.
 * - Row Level Security is ON with no policies: Supabase's public Data API (anon/authenticated keys)
 *   can't read or write these tables. Only aznar-api, connecting as the database owner, can.
 */

const id = () => uuid('id').primaryKey().defaultRandom()
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date())
const money = (name: string) => numeric(name, { precision: 12, scale: 2 })
const day = (name: string) => date(name, { mode: 'string' })
const instant = (name: string) => timestamp(name, { withTimezone: true })
const employeeRef = () =>
  uuid('employee_id')
    .notNull()
    .references(() => employees.id, { onDelete: 'cascade' })

export const approvalStatus = ['pending', 'approved', 'rejected'] as const

/**
 * Default companies seeded on first boot (matching FleetWatch's initial OwnerCodes).
 * Additional companies can be added dynamically at runtime in APAY and are stored in `settings['companies']`.
 */
export const defaultCompanies = ['ASC', 'EBASCO', 'TSTI'] as const
export const companies = defaultCompanies
export type Company = string
const companyCol = () => text('company').notNull().default('ASC')

/** Where a punch was made: degrees, accuracy in metres, and distance from the nearest allowed site (if any are set) */
export type GeoPoint = { lat: number; lng: number; accuracy: number; site?: string; distance?: number; outside?: boolean }

/* -------------------------------- Employees -------------------------------- */

export const employees = pgTable(
  'employees',
  {
    id: id(),
    employeeNo: text('employee_no').notNull().unique(),
    /** Employer of record. Moving someone to another company is a transfer (logged in their movement history). */
    company: companyCol(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    position: text('position').notNull(),
    department: text('department').notNull(),
    employmentType: text('employment_type', { enum: ['Regular', 'Probationary', 'Contractual'] })
      .notNull()
      .default('Regular'),
    status: text('status', { enum: ['active', 'on_leave', 'resigned'] })
      .notNull()
      .default('active'),
    monthlyBasic: money('monthly_basic').notNull(),
    hireDate: day('hire_date').notNull(),
    birthday: day('birthday'),
    phone: text('phone').notNull().default(''),
    address: text('address').notNull().default(''),
    manager: text('manager').notNull().default(''),
    workSchedule: text('work_schedule').notNull().default('Mon–Fri · 8:00 AM – 5:00 PM'),
    taxStatus: text('tax_status', { enum: ['S', 'ME', 'S1', 'ME1', 'ME2'] })
      .notNull()
      .default('S'),
    bankName: text('bank_name').notNull().default(''),
    bankAccount: text('bank_account').notNull().default(''),
    sss: text('sss').notNull().default(''),
    philhealth: text('philhealth').notNull().default(''),
    pagibig: text('pagibig').notNull().default(''),
    tin: text('tin').notNull().default(''),
    emergencyName: text('emergency_name').notNull().default(''),
    emergencyRelation: text('emergency_relation').notNull().default(''),
    emergencyPhone: text('emergency_phone').notNull().default(''),
    // HRIS profile (Phase 1). `address` above is the present address.
    middleName: text('middle_name').notNull().default(''),
    gender: text('gender', { enum: ['', 'male', 'female'] })
      .notNull()
      .default(''),
    civilStatus: text('civil_status', { enum: ['', 'single', 'married', 'widowed', 'separated', 'annulled'] })
      .notNull()
      .default(''),
    permanentAddress: text('permanent_address').notNull().default(''),
    spouseName: text('spouse_name').notNull().default(''),
    /** How the rate is quoted; payroll still computes from monthlyBasic (daily-paid computation is Phase 2) */
    payBasis: text('pay_basis', { enum: ['monthly', 'daily'] })
      .notNull()
      .default('monthly'),
    /** Job level / rank, e.g. "Rank & File", "Supervisor", "Officer" */
    level: text('level').notNull().default(''),
    skills: jsonb('skills')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Assigned shift; null = the company default (Settings shift start, 8-hour day, Mon–Fri) */
    shiftId: uuid('shift_id').references((): AnyPgColumn => shifts.id, { onDelete: 'set null' }),
    /** Last day of work, set when the employee resigns or is separated (final pay is computed up to here) */
    separationDate: day('separation_date'),
    separationReason: text('separation_reason', { enum: ['', 'resignation', 'end_of_contract', 'termination', 'retirement', 'redundancy', 'death', 'other'] })
      .notNull()
      .default(''),
    vacationCredits: integer('vacation_credits').notNull().default(15),
    sickCredits: integer('sick_credits').notNull().default(15),
    emergencyCredits: integer('emergency_credits').notNull().default(3),
    birthdayCredits: integer('birthday_credits').notNull().default(1),
    /** Data privacy (checklist #86): when the employee acknowledged the privacy notice, and which version */
    privacyConsentAt: instant('privacy_consent_at'),
    privacyConsentVersion: text('privacy_consent_version').notNull().default(''),
    /** Set when personal data was erased after the retention period (the payroll history stays, without identity) */
    anonymizedAt: instant('anonymized_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('employees_department_idx').on(t.department), index('employees_status_idx').on(t.status), index('employees_company_idx').on(t.company)],
).enableRLS()

/* ------------------------------ Shifts & holidays ------------------------------ */

/**
 * Shift codes. Times are minutes after midnight (Manila); an end earlier than the start runs past midnight.
 * `restDays` are weekdays 0 = Sunday … 6 = Saturday.
 */
export const shifts = pgTable('shifts', {
  id: id(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  startMinutes: integer('start_minutes').notNull(),
  endMinutes: integer('end_minutes').notNull(),
  breakMinutes: integer('break_minutes').notNull().default(60),
  restDays: jsonb('rest_days')
    .$type<number[]>()
    .notNull()
    .default(sql`'[0,6]'::jsonb`),
  active: boolean('active').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

/** Holiday calendar used for attendance and holiday pay. Pre-loaded from the proclamations; HR maintains it. */
export const holidays = pgTable('holidays', {
  date: day('date').primaryKey(),
  name: text('name').notNull(),
  type: text('type', { enum: ['regular', 'special'] }).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

export const employeeRecordKinds = [
  'child',
  'education',
  'employment_history',
  'training',
  'certification',
  'medical',
  'appraisal',
  'disciplinary',
  'asset',
  'movement',
] as const
export type EmployeeRecordKind = (typeof employeeRecordKinds)[number]

/**
 * Repeating parts of an employee's 201 file (children, education, trainings, licenses, medical results,
 * appraisals, disciplinary actions, assets, movement history). `data` is validated per kind in
 * src/services/employeeRecords.ts. `auto` rows (movement logged on employee changes) can't be edited.
 */
export const employeeRecords = pgTable(
  'employee_records',
  {
    id: id(),
    employeeId: employeeRef(),
    kind: text('kind', { enum: employeeRecordKinds }).notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    auto: boolean('auto').notNull().default(false),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('employee_records_employee_kind_idx').on(t.employeeId, t.kind)],
).enableRLS()

/* ----------------------------------- Users ----------------------------------- */

export const users = pgTable('users', {
  id: id(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  title: text('title').notNull().default(''),
  role: text('role', { enum: ['employee', 'hr', 'payroll_admin', 'finance', 'management'] }).notNull(),
  /** Staff can also be employees — this links them to their own AZONE record */
  employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
  active: boolean('active').notNull().default(true),
  /** Set when the password was issued by HR (new account or reset): AZONE makes the person choose their own before anything else */
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  lastLoginAt: instant('last_login_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

/** One-time "forgot password" links. Only a SHA-256 hash of the token is stored, so a leaked table can't reset anyone. */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: instant('expires_at').notNull(),
    usedAt: instant('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('password_reset_tokens_user_idx').on(t.userId)],
).enableRLS()

/* ------------------------------- Time & leave ------------------------------- */

export const attendance = pgTable(
  'attendance',
  {
    id: id(),
    employeeId: employeeRef(),
    date: day('date').notNull(),
    timeIn: instant('time_in'),
    breakOut: instant('break_out'),
    breakIn: instant('break_in'),
    timeOut: instant('time_out'),
    source: text('source', { enum: ['azone', 'biometric', 'manual', 'upload'] })
      .notNull()
      .default('azone'),
    /** Geo-tag of each AZONE punch (checklist #88), keyed by punch kind */
    geo: jsonb('geo').$type<Partial<Record<'timeIn' | 'breakOut' | 'breakIn' | 'timeOut', GeoPoint>>>(),
    /** Biometric device that sent the punches, if any */
    deviceId: uuid('device_id').references((): AnyPgColumn => biometricDevices.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('attendance_employee_date_uq').on(t.employeeId, t.date), index('attendance_date_idx').on(t.date)],
).enableRLS()

export const leaves = pgTable(
  'leaves',
  {
    id: id(),
    employeeId: employeeRef(),
    type: text('type', { enum: ['vacation', 'sick', 'emergency', 'birthday', 'unpaid'] }).notNull(),
    startDate: day('start_date').notNull(),
    endDate: day('end_date').notNull(),
    days: integer('days').notNull(),
    reason: text('reason').notNull().default(''),
    paid: boolean('paid').notNull(),
    status: text('status', { enum: approvalStatus }).notNull().default('pending'),
    decidedBy: text('decided_by'),
    createdAt: createdAt(),
  },
  (t) => [index('leaves_employee_idx').on(t.employeeId), index('leaves_range_idx').on(t.startDate, t.endDate)],
).enableRLS()

export const employeeRequests = pgTable(
  'employee_requests',
  {
    id: id(),
    employeeId: employeeRef(),
    // Plain text column (no DB constraint): 'reimbursement' stays listed only so older rows still type-check;
    // new requests are limited to requestKinds in routes/azone.ts
    kind: text('kind', {
      enum: [
        'coe',
        'schedule_change',
        'overtime',
        'maternity_leave',
        'paternity_leave',
        'solo_parent_leave',
        'study_leave',
        'other',
        'reimbursement',
        // Time filings (Phase 3): structured `data`, applied to attendance when approved
        'dtr_discrepancy',
        'no_dtr',
        'undertime',
        'official_business',
      ],
    }).notNull(),
    title: text('title').notNull(),
    details: text('details').notNull(),
    status: text('status', { enum: approvalStatus }).notNull().default('pending'),
    decidedBy: text('decided_by'),
    /** Structured fields of a time filing (see services/filings.ts); null for free-text requests */
    data: jsonb('data').$type<Record<string, unknown>>(),
    /** Dates the filing covers, for date-range lookups (official business can span days) */
    startDate: day('start_date'),
    endDate: day('end_date'),
    /** Set when HR filed it on the employee's behalf in APAY */
    filedById: uuid('filed_by_id').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('requests_employee_idx').on(t.employeeId), index('requests_kind_dates_idx').on(t.kind, t.status, t.startDate, t.endDate)],
).enableRLS()

export const overtime = pgTable(
  'overtime',
  {
    id: id(),
    employeeId: employeeRef(),
    date: day('date').notNull(),
    hours: real('hours').notNull(),
    kind: text('kind', { enum: ['regular', 'restDay', 'specialHoliday', 'regularHoliday'] })
      .notNull()
      .default('regular'),
    reason: text('reason').notNull().default(''),
    status: text('status', { enum: approvalStatus }).notNull().default('pending'),
    decidedBy: text('decided_by'),
    /** Set when HR turned an AZONE "Overtime Request" into payable hours (APAY Requests inbox) */
    requestId: uuid('request_id').references(() => employeeRequests.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('overtime_employee_date_idx').on(t.employeeId, t.date)],
).enableRLS()

/* ---------------------------------- Payroll ---------------------------------- */

export const adjustments = pgTable(
  'adjustments',
  {
    id: id(),
    employeeId: employeeRef(),
    kind: text('kind', { enum: ['allowance', 'deduction'] }).notNull(),
    category: text('category', { enum: ['de_minimis', 'taxable', 'loan', 'other'] }).notNull(),
    name: text('name').notNull(),
    amount: money('amount').notNull(),
    balance: money('balance'),
    /** Loans only: type, amount borrowed and when deductions started */
    loanType: text('loan_type', { enum: ['sss', 'pagibig', 'company', 'cash_advance', 'other'] }),
    principal: money('principal'),
    startDate: day('start_date'),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('adjustments_employee_idx').on(t.employeeId)],
).enableRLS()

export const periodStatus = ['draft', 'computed', 'review', 'approved', 'released'] as const

export const payrollPeriods = pgTable(
  'payroll_periods',
  {
  id: id(),
  /** Each company runs its own payroll: one period per company per cut-off */
  company: companyCol(),
  startDate: day('start_date').notNull(),
  endDate: day('end_date').notNull(),
  label: text('label').notNull(),
  payDate: day('pay_date').notNull(),
  status: text('status', { enum: periodStatus }).notNull().default('draft'),
  headcount: integer('headcount').notNull().default(0),
  gross: money('gross').notNull().default('0'),
  deductions: money('deductions').notNull().default('0'),
  net: money('net').notNull().default('0'),
  employerContributions: money('employer_contributions').notNull().default('0'),
  computedAt: instant('computed_at'),
  computedById: uuid('computed_by_id').references(() => users.id),
  approvedBy: text('approved_by'),
  approvedById: uuid('approved_by_id').references(() => users.id),
  releasedAt: instant('released_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('payroll_periods_company_end_uq').on(t.company, t.endDate)],
).enableRLS()

/** A payslip earning/deduction. `adjustmentId` ties a deduction to its loan (lines computed before Phase 3 match by label). */
export type LineItem = {
  label: string
  amount: string
  adjustmentId?: string
  /** One-time earnings: what it is, and how much of it is tax-exempt */
  kind?: PayEntryKind
  exempt?: string
  /** Leave conversion: days converted */
  days?: number
  payEntryId?: string
}

export const payEntryKinds = ['thirteenth_month', 'bonus', 'leave_conversion', 'other_taxable', 'other_non_taxable', 'deduction'] as const
export type PayEntryKind = (typeof payEntryKinds)[number]

/**
 * One-time entries for one cut-off (Phase 2B): bonuses, leave conversion, other earnings or deductions.
 * The 13th month is added automatically to the December 16–31 cut-off (it can also be entered here by hand).
 */
export const payEntries = pgTable(
  'pay_entries',
  {
    id: id(),
    periodId: uuid('period_id')
      .notNull()
      .references((): AnyPgColumn => payrollPeriods.id, { onDelete: 'cascade' }),
    employeeId: employeeRef(),
    kind: text('kind', { enum: payEntryKinds }).notNull(),
    label: text('label').notNull(),
    /** Fixed amount; for leave conversion it's computed from `days` × the daily rate when the payroll is computed */
    amount: money('amount').notNull().default('0'),
    days: real('days'),
    createdById: uuid('created_by_id').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('pay_entries_period_idx').on(t.periodId), index('pay_entries_employee_idx').on(t.employeeId)],
).enableRLS()

/** One employee's computed pay for one cut-off. Frozen once the period is approved. */
export const payrollLines = pgTable(
  'payroll_lines',
  {
    id: id(),
    periodId: uuid('period_id')
      .notNull()
      .references(() => payrollPeriods.id, { onDelete: 'cascade' }),
    employeeId: employeeRef(),
    // Snapshot of the employee at computation time — later edits never change a payslip
    employeeNo: text('employee_no').notNull(),
    name: text('name').notNull(),
    department: text('department').notNull(),
    monthlyBasic: money('monthly_basic').notNull(),
    basicPay: money('basic_pay').notNull(),
    holidayPay: money('holiday_pay').notNull().default('0'),
    nightDiffPay: money('night_diff_pay').notNull().default('0'),
    overtimePay: money('overtime_pay').notNull(),
    allowances: money('allowances').notNull(),
    absencesDeduction: money('absences_deduction').notNull(),
    lateDeduction: money('late_deduction').notNull(),
    /** One-time earnings (13th month, bonuses, leave conversion…), itemized in extraItems */
    extraEarnings: money('extra_earnings').notNull().default('0'),
    grossPay: money('gross_pay').notNull(),
    sss: money('sss').notNull(),
    philhealth: money('philhealth').notNull(),
    pagibig: money('pagibig').notNull(),
    taxableIncome: money('taxable_income').notNull(),
    withholdingTax: money('withholding_tax').notNull(),
    otherDeductions: money('other_deductions').notNull(),
    totalDeductions: money('total_deductions').notNull(),
    netPay: money('net_pay').notNull(),
    employerSss: money('employer_sss').notNull(),
    employerPhilhealth: money('employer_philhealth').notNull(),
    employerPagibig: money('employer_pagibig').notNull(),
    allowanceItems: jsonb('allowance_items')
      .$type<LineItem[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    deductionItems: jsonb('deduction_items')
      .$type<LineItem[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    extraItems: jsonb('extra_items')
      .$type<LineItem[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('payroll_lines_period_employee_uq').on(t.periodId, t.employeeId), index('payroll_lines_employee_idx').on(t.employeeId)],
).enableRLS()

/** Cut-off attendance entered by HR (edited or uploaded) — replaces the DTR-derived summary for that employee and period. */
export const attendanceOverrides = pgTable(
  'attendance_overrides',
  {
    id: id(),
    periodId: uuid('period_id')
      .notNull()
      .references(() => payrollPeriods.id, { onDelete: 'cascade' }),
    employeeId: employeeRef(),
    daysPresent: real('days_present').notNull(),
    absentDays: real('absent_days').notNull(),
    lateMinutes: integer('late_minutes').notNull(),
    paidLeaveDays: real('paid_leave_days').notNull(),
    unpaidLeaveDays: real('unpaid_leave_days').notNull(),
    source: text('source', { enum: ['manual', 'upload'] }).notNull(),
    updatedById: uuid('updated_by_id').references(() => users.id),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('attendance_overrides_period_employee_uq').on(t.periodId, t.employeeId)],
).enableRLS()

export type FinalPayItem = { key: string; label: string; amount: string; note?: string; /** HR can untick an item */ included: boolean }
export type ClearanceItem = { key: string; label: string; done: boolean; note?: string }

/**
 * Clearance & final pay (checklist #36): one statement per separated employee. Draft while HR works on it;
 * approved locks the figures; released settles the loans and marks the employee resigned.
 */
export const finalPays = pgTable('final_pays', {
  id: id(),
  employeeId: employeeRef().unique(),
  separationDate: day('separation_date').notNull(),
  status: text('status', { enum: ['draft', 'approved', 'released'] })
    .notNull()
    .default('draft'),
  earnings: jsonb('earnings').$type<FinalPayItem[]>().notNull(),
  deductions: jsonb('deductions').$type<FinalPayItem[]>().notNull(),
  clearance: jsonb('clearance').$type<ClearanceItem[]>().notNull(),
  /** Figures behind the statement (basic earned, taxable YTD, tax due…) for the printout */
  basis: jsonb('basis').$type<Record<string, string | number>>().notNull(),
  netPay: money('net_pay').notNull(),
  approvedBy: text('approved_by'),
  releasedAt: instant('released_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

/* --------------------------------- Shipping (Phase 5) --------------------------------- */

export const vesselTypes = ['roro', 'passenger', 'cargo', 'container', 'tanker', 'bulk', 'tug', 'other'] as const

/** The fleet (checklist #44, #45). */
export const vessels = pgTable('vessels', {
  id: id(),
  name: text('name').notNull().unique(),
  /** Registered owner (FleetWatch's vessel owner) */
  company: companyCol(),

  imoNo: text('imo_no').notNull().default(''),
  type: text('type', { enum: vesselTypes }).notNull().default('other'),
  flag: text('flag').notNull().default('Philippines'),
  grossTonnage: real('gross_tonnage'),
  homePort: text('home_port').notNull().default(''),
  /** Crew complement the vessel needs (for manning) */
  complement: integer('complement'),
  status: text('status', { enum: ['active', 'drydock', 'laid_up', 'sold'] })
    .notNull()
    .default('active'),
  notes: text('notes').notNull().default(''),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

export const disembarkReasons = ['end_of_contract', 'transfer', 'vacation', 'medical', 'emergency', 'termination', 'other'] as const

/**
 * Embarkation / disembarkation records (checklist #44). One row per stint aboard; no disembark date = still aboard.
 * The sequence of stints is the crew movement across vessels (#45).
 */
export const crewAssignments = pgTable(
  'crew_assignments',
  {
    id: id(),
    employeeId: employeeRef(),
    vesselId: uuid('vessel_id')
      .notNull()
      .references(() => vessels.id, { onDelete: 'restrict' }),
    /** Rank / position aboard, e.g. Master, Chief Mate, AB, Oiler */
    rank: text('rank').notNull(),
    embarkDate: day('embark_date').notNull(),
    embarkPort: text('embark_port').notNull().default(''),
    disembarkDate: day('disembark_date'),
    disembarkPort: text('disembark_port').notNull().default(''),
    disembarkReason: text('disembark_reason', { enum: disembarkReasons }),
    remarks: text('remarks').notNull().default(''),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('crew_assignments_employee_idx').on(t.employeeId, t.embarkDate), index('crew_assignments_vessel_idx').on(t.vesselId, t.embarkDate)],
).enableRLS()

/**
 * Crew rotation plan: a crew change scheduled for a future date. `joiningEmployeeId` empty = open slot (nobody lined up yet);
 * `relievesId` = the stint of the seafarer being relieved. Completing it records the disembarkation and the new embarkation.
 */
export const crewRotations = pgTable(
  'crew_rotations',
  {
    id: id(),
    vesselId: uuid('vessel_id')
      .notNull()
      .references(() => vessels.id, { onDelete: 'restrict' }),
    rank: text('rank').notNull(),
    plannedDate: day('planned_date').notNull(),
    port: text('port').notNull().default(''),
    joiningEmployeeId: uuid('joining_employee_id').references((): AnyPgColumn => employees.id, { onDelete: 'set null' }),
    relievesId: uuid('relieves_id').references(() => crewAssignments.id, { onDelete: 'set null' }),
    status: text('status', { enum: ['planned', 'completed', 'cancelled'] })
      .notNull()
      .default('planned'),
    /** The embarkation stint created when the change was completed */
    stintId: uuid('stint_id').references(() => crewAssignments.id, { onDelete: 'set null' }),
    remarks: text('remarks').notNull().default(''),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('crew_rotations_vessel_idx').on(t.vesselId, t.plannedDate), index('crew_rotations_status_idx').on(t.status, t.plannedDate)],
).enableRLS()

export const cadetStages = ['applicant', 'screening', 'accepted', 'onboard', 'completed', 'hired', 'dropped'] as const
export type CadetStage = (typeof cadetStages)[number]

/**
 * Cadetship lifecycle (checklist #28): a maritime cadet from application through shipboard training to hiring.
 * Cadets aren't employees until hired (then `employeeId` links the 201 file).
 */
export const cadets = pgTable('cadets', {
  id: id(),
  company: companyCol(),

  firstName: text('first_name').notNull(),
  middleName: text('middle_name').notNull().default(''),
  lastName: text('last_name').notNull(),
  email: text('email').notNull().default(''),
  phone: text('phone').notNull().default(''),
  birthday: day('birthday'),
  school: text('school').notNull().default(''),
  /** e.g. BS Marine Transportation (deck), BS Marine Engineering (engine) */
  course: text('course', { enum: ['bsmt', 'bsmare', 'other'] })
    .notNull()
    .default('bsmt'),
  batch: text('batch').notNull().default(''),
  stage: text('stage', { enum: cadetStages }).notNull().default('applicant'),
  stageHistory: jsonb('stage_history')
    .$type<{ stage: CadetStage; date: string; note: string; by: string }[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  vesselId: uuid('vessel_id').references(() => vessels.id, { onDelete: 'set null' }),
  embarkDate: day('embark_date'),
  disembarkDate: day('disembark_date'),
  /** Sea service the school requires (days); 365 for the usual 12-month shipboard training */
  requiredSeaDays: integer('required_sea_days').notNull().default(365),
  /** Training record book / onboard evaluation notes */
  evaluation: text('evaluation').notNull().default(''),
  employeeId: uuid('employee_id').references((): AnyPgColumn => employees.id, { onDelete: 'set null' }),
  remarks: text('remarks').notNull().default(''),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

/** License expiry alerts already sent (so each threshold notifies once). Checklist #87. */
export const licenseAlerts = pgTable(
  'license_alerts',
  {
    id: id(),
    recordId: uuid('record_id')
      .notNull()
      .references(() => employeeRecords.id, { onDelete: 'cascade' }),
    /** The expiry date it was sent for (a renewed license gets new alerts) */
    expiryDate: day('expiry_date').notNull(),
    /** 60, 30 or 0 (= expired) days before expiry */
    threshold: integer('threshold').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('license_alerts_uq').on(t.recordId, t.expiryDate, t.threshold)],
).enableRLS()

/** Payslip emails sent on release (or resent), one row per attempt. The email holds a link, never amounts. */
export const payslipEmails = pgTable(
  'payslip_emails',
  {
    id: id(),
    periodId: uuid('period_id')
      .notNull()
      .references(() => payrollPeriods.id, { onDelete: 'cascade' }),
    employeeId: employeeRef(),
    email: text('email').notNull(),
    /** not_configured = no SMTP server set, so nothing was sent */
    status: text('status', { enum: ['sent', 'failed', 'not_configured'] }).notNull(),
    error: text('error'),
    sentById: uuid('sent_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('payslip_emails_period_idx').on(t.periodId, t.createdAt)],
).enableRLS()

/* -------------------------- Communication & admin -------------------------- */

export const announcements = pgTable(
  'announcements',
  {
    id: id(),
    /** null = every company's employees */
    company: text('company'),

    category: text('category', { enum: ['HR', 'General', 'Policy', 'Event'] }).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    author: text('author').notNull(),
    status: text('status', { enum: ['published', 'draft'] })
      .notNull()
      .default('draft'),
    audience: text('audience').notNull().default('all'),
    pinned: boolean('pinned').notNull().default(false),
    /** Optional last day (YYYY-MM-DD, Manila) this announcement displays on AZONE; null = no expiry */
    displayUntil: day('display_until'),
    /** Optional uploaded background or poster image (data URL or HTTPS URL) */
    imageUrl: text('image_url'),
    /** 'background' = photo behind title & text; 'poster' = display image cleanly without text overlay */
    imageMode: text('image_mode', { enum: ['background', 'poster'] }).notNull().default('background'),
    publishedAt: instant('published_at').notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('announcements_status_idx').on(t.status, t.publishedAt)],
).enableRLS()

export const announcementComments = pgTable(
  'announcement_comments',
  {
    id: id(),
    announcementId: uuid('announcement_id')
      .notNull()
      .references(() => announcements.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    authorName: text('author_name').notNull(),
    authorTitle: text('author_title').notNull().default(''),
    body: text('body').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('announcement_comments_ann_idx').on(t.announcementId, t.createdAt)],
).enableRLS()

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    employeeId: employeeRef(),
    kind: text('kind', { enum: ['payslip', 'leave', 'announcement', 'request', 'attendance', 'license'] }).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    link: text('link'),
    read: boolean('read').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index('notifications_employee_idx').on(t.employeeId, t.createdAt)],
).enableRLS()

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: updatedAt(),
}).enableRLS()

export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    actor: text('actor').notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    target: text('target').notNull().default(''),
    /** The company APAY was working in; null = not company-specific (e.g. an account's own password change) */
    company: text('company'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_created_idx').on(t.createdAt)],
).enableRLS()

export type Employee = typeof employees.$inferSelect
export type PayrollPeriod = typeof payrollPeriods.$inferSelect
export type PayrollLine = typeof payrollLines.$inferSelect

/* ----------------------------- Profile pictures ----------------------------- */

/**
 * One small square JPEG/PNG/WebP per employee, stored as a data URL (AZONE resizes to 256px before upload, ~15–40 KB).
 * Kept out of `employees` so APAY's employee lists don't pull image data.
 */
export const employeeAvatars = pgTable('employee_avatars', {
  employeeId: uuid('employee_id')
    .primaryKey()
    .references(() => employees.id, { onDelete: 'cascade' }),
  dataUrl: text('data_url').notNull(),
  updatedAt: updatedAt(),
}).enableRLS()

/* --------------------------- Password reset requests --------------------------- */

/**
 * "Forgot password?" from AZONE. There is no email service, so HR handles these in APAY by
 * issuing a temporary password and giving it to the employee in person.
 */
export const passwordResetRequests = pgTable(
  'password_reset_requests',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['pending', 'resolved', 'dismissed'] })
      .notNull()
      .default('pending'),
    createdAt: createdAt(),
    resolvedAt: instant('resolved_at'),
    resolvedById: uuid('resolved_by_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('password_reset_status_idx').on(t.status, t.createdAt)],
).enableRLS()

/* --------------------------------- Phase 6: platform --------------------------------- */

/**
 * Biometric devices that push punches to /integrations/biometrics (checklist #84).
 * Only a SHA-256 hash of the device key is stored; the key itself is shown to HR once.
 */
export const biometricDevices = pgTable('biometric_devices', {
  id: id(),
  name: text('name').notNull(),
  location: text('location').notNull().default(''),
  keyHash: text('key_hash').notNull().unique(),
  /** First characters of the key, so HR can tell keys apart */
  keyPrefix: text('key_prefix').notNull(),
  active: boolean('active').notNull().default(true),
  lastSeenAt: instant('last_seen_at'),
  lastBatch: jsonb('last_batch').$type<{ received: number; saved: number; skipped: number; errors: string[] }>(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

export const applicantStages = ['applied', 'screening', 'interview', 'offer', 'hired', 'rejected', 'withdrawn'] as const
export type ApplicantStage = (typeof applicantStages)[number]

/** Pre-employment requirements (checklist #51) — keys of `applicants.documents` */
export const preEmploymentDocs = [
  'resume',
  'nbi',
  'medical',
  'birth_certificate',
  'diploma',
  'tor',
  'sss',
  'philhealth',
  'pagibig',
  'tin',
  'id_photo',
  'coe_previous',
  'bir_2316_previous',
] as const
export type PreEmploymentDoc = (typeof preEmploymentDocs)[number]
export type DocStatus = { received: boolean; date?: string; note?: string }

/** Applicant tracking (checklist #50): job applicants from application to hiring; hiring links the new 201 file. */
export const applicants = pgTable(
  'applicants',
  {
    id: id(),
    company: companyCol(),

    firstName: text('first_name').notNull(),
    middleName: text('middle_name').notNull().default(''),
    lastName: text('last_name').notNull(),
    email: text('email').notNull().default(''),
    phone: text('phone').notNull().default(''),
    position: text('position').notNull(),
    department: text('department').notNull().default(''),
    source: text('source').notNull().default(''),
    expectedSalary: money('expected_salary'),
    appliedDate: day('applied_date').notNull(),
    stage: text('stage', { enum: applicantStages }).notNull().default('applied'),
    stageHistory: jsonb('stage_history')
      .$type<{ stage: ApplicantStage; date: string; note: string; by: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    interviewAt: instant('interview_at'),
    rating: integer('rating'),
    documents: jsonb('documents')
      .$type<Partial<Record<PreEmploymentDoc, DocStatus>>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    notes: text('notes').notNull().default(''),
    employeeId: uuid('employee_id').references((): AnyPgColumn => employees.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('applicants_stage_idx').on(t.stage)],
).enableRLS()

/* --------------------------------- Trainees --------------------------------- */

export const traineeKinds = ['apprentice', 'ojt'] as const
export type TraineeKind = (typeof traineeKinds)[number]
export const traineeStatuses = ['ongoing', 'completed', 'withdrawn'] as const
export const traineeDayStatuses = ['present', 'absent', 'excused'] as const

/**
 * Apprentices (TESDA) and interns / OJT students. They aren't employees: no payroll, no AZONE account —
 * HR keeps their profile and daily attendance on the Trainees page.
 */
export const trainees = pgTable(
  'trainees',
  {
    id: id(),
    company: companyCol(),

    kind: text('kind', { enum: traineeKinds }).notNull(),
    firstName: text('first_name').notNull(),
    middleName: text('middle_name').notNull().default(''),
    lastName: text('last_name').notNull(),
    email: text('email').notNull().default(''),
    phone: text('phone').notNull().default(''),
    department: text('department').notNull().default(''),
    supervisor: text('supervisor').notNull().default(''),
    startDate: day('start_date').notNull(),
    endDate: day('end_date'),
    status: text('status', { enum: traineeStatuses }).notNull().default('ongoing'),
    /** Apprentice: trade / qualification and the TESDA apprenticeship agreement number */
    trade: text('trade').notNull().default(''),
    agreementNo: text('agreement_no').notNull().default(''),
    /** OJT: school, course and the school's coordinator */
    school: text('school').notNull().default(''),
    course: text('course').notNull().default(''),
    coordinator: text('coordinator').notNull().default(''),
    coordinatorContact: text('coordinator_contact').notNull().default(''),
    /** Hours the program requires (OJT practicum hours); null = no target */
    requiredHours: integer('required_hours'),
    remarks: text('remarks').notNull().default(''),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('trainees_kind_idx').on(t.kind, t.status)],
).enableRLS()

/** One trainee's day, entered by HR. Times are Manila 'HH:mm'; `minutes` is the time rendered (breaks excluded). */
export const traineeAttendance = pgTable(
  'trainee_attendance',
  {
    id: id(),
    traineeId: uuid('trainee_id')
      .notNull()
      .references(() => trainees.id, { onDelete: 'cascade' }),
    date: day('date').notNull(),
    status: text('status', { enum: traineeDayStatuses }).notNull().default('present'),
    timeIn: text('time_in'),
    breakOut: text('break_out'),
    breakIn: text('break_in'),
    timeOut: text('time_out'),
    minutes: integer('minutes').notNull().default(0),
    remarks: text('remarks').notNull().default(''),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('trainee_attendance_day_idx').on(t.traineeId, t.date)],
).enableRLS()
