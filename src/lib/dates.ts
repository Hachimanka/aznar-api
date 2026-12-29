/**
 * All business dates are in Philippine time (UTC+8, no DST), regardless of where the server runs.
 * Calendar days are stored as 'yyyy-MM-dd' strings; instants as Date.
 */
export const TZ = 'Asia/Manila'
const OFFSET_MS = 8 * 60 * 60 * 1000

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })

/** 'yyyy-MM-dd' of an instant, in Manila. */
export function manilaDate(d: Date = new Date()) {
  return dayFmt.format(d)
}

/** Minutes since local midnight in Manila. */
export function manilaMinutes(d: Date) {
  const local = new Date(d.getTime() + OFFSET_MS)
  return local.getUTCHours() * 60 + local.getUTCMinutes()
}

/** The instant for a Manila wall-clock time on a calendar day. */
export function manilaInstant(day: string, hours: number, minutes: number) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d, hours, minutes) - OFFSET_MS)
}

/** Pure calendar arithmetic on 'yyyy-MM-dd'. */
export function addDays(day: string, n: number) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

export function isWeekend(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return dow === 0 || dow === 6
}

export function eachDay(start: string, end: string) {
  const out: string[] = []
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d)
  return out
}

export function lastDayOfMonth(year: number, month1: number) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate()
}

/** The semi-monthly cut-off (26–10 or 11–25, paydays on the 10th and 25th) that contains a calendar day. */
export function cutoffFor(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (d <= 10) {
    const pm = m === 1 ? 12 : m - 1
    const py = m === 1 ? y - 1 : y
    return { start: `${py}-${pad(pm)}-26`, end: `${y}-${pad(m)}-10` }
  }
  if (d <= 25) {
    return { start: `${y}-${pad(m)}-11`, end: `${y}-${pad(m)}-25` }
  }
  const nm = m === 12 ? 1 : m + 1
  const ny = m === 12 ? y + 1 : y
  return { start: `${y}-${pad(m)}-26`, end: `${ny}-${pad(nm)}-10` }
}

const short = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

/** "Dec 11 – 25, 2026", "Nov 26 – Dec 10, 2026", or "Dec 26, 2026 – Jan 10, 2027" */
export function periodLabel(start: string, end: string) {
  const s = new Date(`${start}T00:00:00Z`)
  const e = new Date(`${end}T00:00:00Z`)
  const sy = start.slice(0, 4)
  const ey = end.slice(0, 4)
  if (sy !== ey) return `${short.format(s)}, ${sy} – ${short.format(e)}, ${ey}`
  if (start.slice(5, 7) !== end.slice(5, 7)) return `${short.format(s)} – ${short.format(e)}, ${ey}`
  return `${short.format(s)} – ${Number(end.slice(8))}, ${ey}`
}
