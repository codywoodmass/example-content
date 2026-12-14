// Business stats for the Time Tracking page: time logged, measured against
// what the studio actually costs to run (Xero) and what was quoted/charged.
// Pure functions only — the page fetches the data and renders the results.
import { localDateKey } from '@/lib/time'
import { mondayOf } from '@/lib/timeTracking'
import { PACKAGE_ESTIMATES } from '@/lib/packageEstimates'

export type StatEntry = { project_id: string | null; phase: string; hours: number; entry_date: string; person?: string | null; billable?: boolean | null }
export type StatProject = {
  id: string; title: string; client: string; address: string; category: string
  shoot_date: string | null; shoot_window_start: string | null; shoot_window_end: string | null
  archived: boolean; amount: number | null; delivered_at: string | null
  delivery_due?: string | null; deliverables?: string | null
}
export type XeroMonth = { month: string | null; label: string; revenue: number; net: number }
export type QuoteHours = { shoot: number; edit: number; preProd: number; source: 'quote' | 'package' }

const CORE_PHASES = ['Pre-Production', 'Shooting', 'Editing']
const sum = (ns: number[]) => ns.reduce((s, n) => s + n, 0)
const hrs = (e: StatEntry) => Number(e.hours) || 0

// Billable = work on a client project that hasn't been flagged otherwise.
// Internal time (meetings, admin, training) is logged with no project.
export const isBillable = (e: StatEntry) => !!e.project_id && e.billable !== false && e.phase !== 'Internal'

// ── 1. Break-even hourly rate ──────────────────────────────────────────────
// What every billable hour has to earn just to cover the studio's costs:
// Xero costs (cost of sales + operating expenses) ÷ billable hours logged,
// over the same completed months. Only months with tracked billable time
// count, so months from before time tracking started don't skew it.
export function breakEvenRate(completedMonths: XeroMonth[], entries: StatEntry[], lookback = 6) {
  const billableByMonth: Record<string, number> = {}
  entries.filter(isBillable).forEach(e => { const m = e.entry_date.slice(0, 7); billableByMonth[m] = (billableByMonth[m] || 0) + hrs(e) })
  const used = completedMonths.slice(-lookback).filter(m => m.month && (billableByMonth[m.month] || 0) > 0)
  if (used.length === 0) return null
  const costs = sum(used.map(m => m.revenue - m.net))
  const hours = sum(used.map(m => billableByMonth[m.month!]))
  return {
    rate: costs / hours,
    avgMonthlyCosts: costs / used.length,
    avgMonthlyBillableHours: hours / used.length,
    fromLabel: used[0].label, toLabel: used[used.length - 1].label, months: used.length,
  }
}

// ── Quoted hours for a project ─────────────────────────────────────────────
// A sent/approved quote's own hours win; otherwise the standard package
// estimate if the job was booked as a package.
export function quotedHoursFor(p: StatProject, quoteByProject: Record<string, any>): QuoteHours | null {
  const q = quoteByProject[p.id]
  if (q && (q.shootHours || q.editHours || q.preProdHours)) {
    return { shoot: Number(q.shootHours) || 0, edit: Number(q.editHours) || 0, preProd: Number(q.preProdHours) || 0, source: 'quote' }
  }
  const pkg = /^PACKAGE:\s*(.+)$/m.exec(p.deliverables || '')?.[1]?.trim()
  const est = pkg ? PACKAGE_ESTIMATES[pkg] : undefined
  return est ? { shoot: est.shootHours, edit: est.editHours, preProd: 0, source: 'package' } : null
}

export function hoursByPhase(entries: StatEntry[]) {
  const out: Record<string, number> = {}
  entries.forEach(e => { out[e.phase] = (out[e.phase] || 0) + hrs(e) })
  return out
}

// ── 2 & 3. Per-job profit and quoted vs. actual ────────────────────────────
// Profit = what the job brings in − every hour spent on it × the break-even
// rate. The break-even rate is the studio's fully-loaded cost per billable
// hour (wages, rent, gear, insurance, vehicle…), so a job at $0 profit
// exactly paid its share of running the business; below $0 it lost money.
export function jobRows(projects: StatProject[], entriesByProject: Record<string, StatEntry[]>, quoteByProject: Record<string, any>, revenueFor: (p: StatProject) => number, costPerHour: number | null) {
  return projects
    .map(p => {
      const es = entriesByProject[p.id] || []
      const hours = sum(es.map(hrs))
      if (hours <= 0) return null
      const byPhase = hoursByPhase(es)
      const revenue = revenueFor(p)
      const quoted = quotedHoursFor(p, quoteByProject)
      const quotedTotal = quoted ? quoted.shoot + quoted.edit + quoted.preProd : null
      const actualCore = sum(CORE_PHASES.map(ph => byPhase[ph] || 0))
      const cost = costPerHour != null ? hours * costPerHour : null
      return {
        id: p.id, title: p.title || p.address || 'Untitled project', client: p.client || 'Unknown client', category: p.category || 'Uncategorised',
        date: p.shoot_date, delivered: !!p.delivered_at, estimated: p.amount == null,
        hours, revenue, rate: revenue > 0 ? revenue / hours : null,
        profit: cost != null ? revenue - cost : null,
        margin: cost != null && revenue > 0 ? (revenue - cost) / revenue : null,
        quoted, quotedTotal, actualCore,
        overrun: quotedTotal ? (actualCore - quotedTotal) / quotedTotal : null,
      }
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
}

// ── 4. Effective rate by client / job type ─────────────────────────────────
// Only jobs with time logged count on both sides (money AND hours), so a
// client with lots of untracked old jobs doesn't look artificially lucrative.
export function effectiveRateBy<K extends 'client' | 'category'>(rows: ReturnType<typeof jobRows>, key: K) {
  const groups: Record<string, { name: string; jobs: number; hours: number; revenue: number; profit: number; hasProfit: boolean }> = {}
  rows.forEach(r => {
    const name = r[key]
    const g = (groups[name] ||= { name, jobs: 0, hours: 0, revenue: 0, profit: 0, hasProfit: r.profit != null })
    g.jobs++; g.hours += r.hours; g.revenue += r.revenue; g.profit += r.profit || 0
  })
  return Object.values(groups)
    .map(g => ({ ...g, rate: g.hours > 0 ? g.revenue / g.hours : null, profit: g.hasProfit ? g.profit : null }))
    .sort((a, b) => b.revenue - a.revenue)
}

// ── 4b. Profit, week on week ───────────────────────────────────────────────
// Same profit math as jobRows (amount charged − hours logged × the break-even
// rate), bucketed by the Monday of the week each job shot — so Cody can see
// whether profit is trending up or down, not just per job. Zero-fills every
// week in the trailing window (including ones with no shoot) so the trend
// stays a continuous week-on-week line rather than only the weeks worked.
export function weeklyProfit(jobs: ReturnType<typeof jobRows>, weeks = 10) {
  const byWeek: Record<string, { revenue: number; profit: number; jobs: number }> = {}
  jobs.filter(j => j.profit != null && j.date).forEach(j => {
    const key = localDateKey(mondayOf(new Date(j.date + 'T12:00:00')))
    const g = (byWeek[key] ||= { revenue: 0, profit: 0, jobs: 0 })
    g.revenue += j.revenue
    g.profit += j.profit || 0
    g.jobs++
  })
  const thisMonday = mondayOf(new Date())
  return Array.from({ length: weeks }, (_, i) => {
    const d = new Date(thisMonday)
    d.setDate(d.getDate() - (weeks - 1 - i) * 7)
    const key = localDateKey(d)
    const g = byWeek[key] || { revenue: 0, profit: 0, jobs: 0 }
    return { start: key, label: d.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }), ...g }
  })
}

// ── 5. Billable vs. non-billable for one person in one week ───────────────
export function billableSplit(weekEntries: StatEntry[], person: string, liveHours = 0, liveBillable = true) {
  const mine = weekEntries.filter(e => e.person === person)
  const billable = sum(mine.filter(isBillable).map(hrs)) + (liveBillable ? liveHours : 0)
  const nonBillable = sum(mine.filter(e => !isBillable(e)).map(hrs)) + (liveBillable ? 0 : liveHours)
  const total = billable + nonBillable
  return { billable, nonBillable, pct: total > 0 ? billable / total : null }
}

// ── 6. Capacity, next 4 working weeks ──────────────────────────────────────
// Work still to do on every undelivered job, placed in the week it'll
// happen: shoot + pre-production in the shoot week, editing the week after
// (or the delivery-due week if one's set). Hours already logged come off,
// so a half-edited job only counts what's left. Undelivered jobs whose shoot
// has passed put their remaining editing into this week.
// Jobs with no quote or package fall back to the booked shoot window plus
// the studio's average edit time for that job type.
export function capacityWeeks(projects: StatProject[], entriesByProject: Record<string, StatEntry[]>, quoteByProject: Record<string, any>, avgEditByCategory: Record<string, number>, weeklyCapacity: number, weeks = 4) {
  const start = mondayOf(new Date())
  const buckets = Array.from({ length: weeks }, (_, i) => {
    const s = new Date(start); s.setDate(s.getDate() + i * 7)
    const e = new Date(s); e.setDate(e.getDate() + 6)
    return { start: localDateKey(s), end: localDateKey(e), label: s.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }), booked: 0, jobs: new Set<string>() }
  })
  const weekIndex = (dateStr: string) => {
    if (dateStr < buckets[0].start) return 0
    return buckets.findIndex(b => dateStr >= b.start && dateStr <= b.end)
  }
  const addDays = (dateStr: string, days: number) => { const d = new Date(dateStr + 'T12:00:00'); d.setDate(d.getDate() + days); return localDateKey(d) }
  const windowHours = (p: StatProject) => {
    if (!p.shoot_window_start || !p.shoot_window_end) return 0
    const [sh, sm] = p.shoot_window_start.split(':').map(Number)
    const [eh, em] = p.shoot_window_end.split(':').map(Number)
    const h = (eh + em / 60) - (sh + sm / 60)
    return Number.isFinite(h) && h > 0 ? h : 0
  }

  projects.filter(p => !p.archived && !p.delivered_at && p.shoot_date).forEach(p => {
    const logged = hoursByPhase(entriesByProject[p.id] || [])
    const q = quotedHoursFor(p, quoteByProject)
    const planShoot = q ? q.shoot + q.preProd : windowHours(p)
    const planEdit = q ? q.edit : (avgEditByCategory[p.category] ?? avgEditByCategory['*'] ?? 0)
    const shootLeft = Math.max(0, planShoot - (logged['Shooting'] || 0) - (logged['Pre-Production'] || 0))
    const editLeft = Math.max(0, planEdit - (logged['Editing'] || 0))
    const shootWeek = weekIndex(p.shoot_date!)
    const editDate = p.delivery_due && p.delivery_due > p.shoot_date! ? p.delivery_due : addDays(p.shoot_date!, 7)
    const editWeek = weekIndex(editDate)
    if (shootLeft > 0 && shootWeek >= 0 && p.shoot_date! >= buckets[0].start) { buckets[shootWeek].booked += shootLeft; buckets[shootWeek].jobs.add(p.id) }
    if (editLeft > 0 && editWeek >= 0) { buckets[editWeek].booked += editLeft; buckets[editWeek].jobs.add(p.id) }
  })

  return buckets.map(b => ({ ...b, jobs: b.jobs.size, capacity: weeklyCapacity, free: weeklyCapacity - b.booked, pct: weeklyCapacity > 0 ? b.booked / weeklyCapacity : null }))
}
