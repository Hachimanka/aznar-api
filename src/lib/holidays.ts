/**
 * Nationwide Philippine holidays that APAY pre-loads (HR can add, edit or remove them in Settings → Holidays).
 * - 2026: Proclamation No. 1006, s. 2025 (signed Sept 3, 2025)
 * - 2027: Proclamation No. 1427, s. 2026 (signed Sept 8, 2026)
 * Eid'l Fitr / Eid'l Adha are proclaimed separately each year once their dates are known — HR adds them.
 * Special *working* days (e.g. EDSA anniversary) are ordinary days for pay, so they aren't listed.
 * Verify against the Official Gazette before each year; the Palace can move or add holidays.
 */
export type HolidayType = 'regular' | 'special'
export type OfficialHoliday = { date: string; name: string; type: HolidayType }

export const OFFICIAL_HOLIDAYS: OfficialHoliday[] = [
  // 2026 — Proclamation No. 1006
  { date: '2026-01-01', name: 'New Year’s Day', type: 'regular' },
  { date: '2026-02-17', name: 'Chinese New Year', type: 'special' },
  { date: '2026-04-02', name: 'Maundy Thursday', type: 'regular' },
  { date: '2026-04-03', name: 'Good Friday', type: 'regular' },
  { date: '2026-04-04', name: 'Black Saturday', type: 'special' },
  { date: '2026-04-09', name: 'Araw ng Kagitingan', type: 'regular' },
  { date: '2026-05-01', name: 'Labor Day', type: 'regular' },
  { date: '2026-06-12', name: 'Independence Day', type: 'regular' },
  { date: '2026-08-21', name: 'Ninoy Aquino Day', type: 'special' },
  { date: '2026-08-31', name: 'National Heroes Day', type: 'regular' },
  { date: '2026-11-01', name: 'All Saints’ Day', type: 'special' },
  { date: '2026-11-02', name: 'All Souls’ Day', type: 'special' },
  { date: '2026-11-30', name: 'Bonifacio Day', type: 'regular' },
  { date: '2026-12-08', name: 'Feast of the Immaculate Conception', type: 'special' },
  { date: '2026-12-24', name: 'Christmas Eve', type: 'special' },
  { date: '2026-12-25', name: 'Christmas Day', type: 'regular' },
  { date: '2026-12-30', name: 'Rizal Day', type: 'regular' },
  { date: '2026-12-31', name: 'Last Day of the Year', type: 'special' },
  // 2027 — Proclamation No. 1427
  { date: '2027-01-01', name: 'New Year’s Day', type: 'regular' },
  { date: '2027-02-06', name: 'Chinese New Year', type: 'special' },
  { date: '2027-03-25', name: 'Maundy Thursday', type: 'regular' },
  { date: '2027-03-26', name: 'Good Friday', type: 'regular' },
  { date: '2027-03-27', name: 'Black Saturday', type: 'special' },
  { date: '2027-04-09', name: 'Araw ng Kagitingan', type: 'regular' },
  { date: '2027-05-01', name: 'Labor Day', type: 'regular' },
  { date: '2027-06-12', name: 'Independence Day', type: 'regular' },
  { date: '2027-08-21', name: 'Ninoy Aquino Day', type: 'special' },
  { date: '2027-08-30', name: 'National Heroes Day', type: 'regular' },
  { date: '2027-11-01', name: 'All Saints’ Day', type: 'special' },
  { date: '2027-11-02', name: 'All Souls’ Day', type: 'special' },
  { date: '2027-11-30', name: 'Bonifacio Day', type: 'regular' },
  { date: '2027-12-08', name: 'Feast of the Immaculate Conception', type: 'special' },
  { date: '2027-12-24', name: 'Christmas Eve', type: 'special' },
  { date: '2027-12-25', name: 'Christmas Day', type: 'regular' },
  { date: '2027-12-30', name: 'Rizal Day', type: 'regular' },
  { date: '2027-12-31', name: 'Last Day of the Year', type: 'special' },
]
