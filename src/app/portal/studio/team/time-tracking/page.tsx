'use client'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import StudioSidebar from '../../StudioSidebar'
import { notify, ToastHost, ConfirmHost } from '@/lib/notify'
import { localDateKey } from '@/lib/time'
import { useTimeTracking, mondayOf, sweepCompletedShoots } from '@/lib/timeTracking'
import { computeSuggestedCost } from '@/lib/rateCard'
import { xeroAuthedFetch } from '@/lib/xeroClient'
import { breakEvenRate, jobRows, effectiveRateBy, billableSplit, capacityWeeks, profitTrend, type XeroMonth, type TrendBucket } from '@/lib/timeStats'

type ProjectLite = { id: string; title: string; client: string; address: string; category: string; shoot_date: string | null; shoot_window_start: string | null; shoot_window_end: string | null; archived: boolean; stage: string; amount: number | null; delivered_at: string | null; travel_km: number | null; pre_production_cost: number | null; delivery_due: string | null; deliverables: string | null }
type EntryLite = { project_id: string | null; phase: string; hours: number; entry_date: string; person: string | null; billable: boolean | null }
type Granularity = 'year' | 'month' | 'week'

const ENTRY_FIELDS = 'project_id, phase, hours, entry_date, person, billable'
const DEFAULT_WEEKLY_HOURS = 40
const CAPACITY_SETTING_KEY = 'weekly_capacity_hours'
const SHOW_MORE_STEP = 15
const money = (n: number) => `${n < 0 ? '−' : ''}$${Math.round(Math.abs(n)).toLocaleString()}`

const PROJECT_PAGE_SIZE = 40
const PROJECT_DEFAULT_SHOWN = 15
const RING_SEGMENT_COLORS = ['rgba(100,150,220,0.85)', 'rgba(210,175,80,0.85)', 'rgba(160,100,220,0.85)', 'rgba(100,200,130,0.85)', 'rgba(210,120,120,0.85)', 'rgba(130,180,200,0.85)']
const INTERNAL_RING_COLOR = 'rgba(200,194,187,0.35)'

export default function TimeTrackingPage() {
  const router = useRouter()
  const [authorized, setAuthorized] = useState(false)
  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) { router.push('/login'); return }
      const { data: profile } = await supabase.from('profiles').select('role').eq('id', session.user.id).maybeSingle()
      // Same gate as Team — studio only, bounced to the dashboard otherwise.
      if (profile?.role !== 'studio') { router.push('/portal/studio'); return }
      setAuthorized(true)
    })
  }, [])

  const tracker = useTimeTracking()
  const [loading, setLoading] = useState(true)
  const [projects, setProjects] = useState<ProjectLite[]>([])
  const [entries, setEntries] = useState<EntryLite[]>([])
  const [teamRoster, setTeamRoster] = useState<string[]>([])
  const [projectSearch, setProjectSearch] = useState('')
  const [projectsExpanded, setProjectsExpanded] = useState(false)
  const [projectsPage, setProjectsPage] = useState(0)
  // The landing view defaults to this week — the main thing being watched —
  // with month and year available as roll-ups. 0 = the current period for
  // whichever granularity is active.
  const [granularity, setGranularity] = useState<Granularity>('week')
  const [periodOffset, setPeriodOffset] = useState(0)
  const [quoteByProject, setQuoteByProject] = useState<Record<string, any>>({})
  // Xero monthly P&L, oldest first; null = not loaded / Xero not connected.
  const [xeroMonths, setXeroMonths] = useState<XeroMonth[] | null>(null)
  const [xeroNote, setXeroNote] = useState<string | null>(null)
  // Hours each person is available per week, editable on the page.
  const [capacityByPerson, setCapacityByPerson] = useState<Record<string, number>>({})
  const [editingCapacity, setEditingCapacity] = useState(false)
  const [capacityDraft, setCapacityDraft] = useState<Record<string, string>>({})
  // Each long list defaults to the most recent 15, expanding independently.
  const [jobsShown, setJobsShown] = useState(SHOW_MORE_STEP)
  const [quotedShown, setQuotedShown] = useState(SHOW_MORE_STEP)
  const [clientRateShown, setClientRateShown] = useState(SHOW_MORE_STEP)

  useEffect(() => { if (authorized) loadAll() }, [authorized])
  useEffect(() => { setProjectsExpanded(false); setProjectsPage(0) }, [projectSearch, granularity, periodOffset])
  useEffect(() => { setPeriodOffset(0) }, [granularity])

  function periodRange(g: Granularity, offset: number) {
    const now = new Date()
    if (g === 'week') {
      const start = mondayOf(now)
      start.setDate(start.getDate() + offset * 7)
      const end = new Date(start)
      end.setDate(end.getDate() + 6)
      return { start, end }
    }
    if (g === 'month') {
      const start = new Date(now.getFullYear(), now.getMonth() + offset, 1)
      const end = new Date(start.getFullYear(), start.getMonth() + 1, 0)
      return { start, end }
    }
    const start = new Date(now.getFullYear() + offset, 0, 1)
    const end = new Date(now.getFullYear() + offset, 11, 31)
    return { start, end }
  }

  async function loadAll() {
    setLoading(true)
    const [projRes, entryRes, teamRes] = await Promise.all([
      // Deliberately no `.eq('archived', ...)` filter — this page's whole
      // point is a complete history, archived projects included.
      supabase.from('projects1').select('id, title, client, address, category, shoot_date, shoot_window_start, shoot_window_end, archived, stage, amount, delivered_at, travel_km, pre_production_cost, delivery_due, deliverables'),
      supabase.from('time_entries').select(ENTRY_FIELDS),
      // The full active roster, not just whoever happens to have hours
      // logged already — otherwise someone with nothing tracked yet for the
      // selected period (e.g. Fin hasn't started his day) just silently
      // disappears from the rings instead of showing at 0h.
      supabase.from('team1').select('name').eq('active', true),
    ])
    if (projRes.error) notify('Could not load projects: ' + projRes.error.message, 'error')
    if (entryRes.error) notify('Could not load time entries: ' + entryRes.error.message, 'error')
    if (teamRes.error) notify('Could not load the team roster: ' + teamRes.error.message, 'error')
    setProjects(projRes.data || [])
    setEntries(entryRes.data || [])
    setTeamRoster((teamRes.data || []).map((t: any) => t.name).filter(Boolean))
    setLoading(false)
    loadQuotes()
    loadXeroMonths()
    loadCapacity()
    // No cron job in this app, so a completed shoot only gets its hours
    // logged once some studio page happens to load — this page is one of
    // the ones checked in on regularly, so it doubles as that trigger.
    const logged = await sweepCompletedShoots(projRes.data || [])
    if (logged) {
      const { data } = await supabase.from('time_entries').select(ENTRY_FIELDS)
      setEntries(data || [])
    }
  }

  // Quoted hours live in each quote's data JSON, linked to the project it
  // became. The newest quote for a project wins if there's more than one.
  async function loadQuotes() {
    const { data, error } = await supabase.from('quotes1').select('project_id, data, created_at').not('project_id', 'is', null).order('created_at', { ascending: true })
    if (error) { notify('Could not load quotes: ' + error.message, 'error'); return }
    const byProject: Record<string, any> = {}
    ;(data || []).forEach((q: any) => { if (q.project_id && q.data) byProject[q.project_id] = q.data })
    setQuoteByProject(byProject)
  }

  async function loadXeroMonths() {
    try {
      const res = await xeroAuthedFetch('/api/xero/pnl?monthlyOnly=1')
      const data = await res.json()
      if (!data.connected) { setXeroNote('Connect Xero on the P&L Overview page to see break-even and profit figures'); return }
      if (data.error) { setXeroNote(data.error); return }
      setXeroMonths(data.monthly || [])
    } catch {
      setXeroNote("Couldn't load costs from Xero")
    }
  }

  async function loadCapacity() {
    const { data } = await supabase.from('studio_settings').select('value').eq('key', CAPACITY_SETTING_KEY).maybeSingle()
    let v: any = data?.value
    if (typeof v === 'string') { try { v = JSON.parse(v) } catch { v = null } }
    if (v && typeof v === 'object') setCapacityByPerson(v)
  }

  async function saveCapacity() {
    const next: Record<string, number> = {}
    for (const [person, raw] of Object.entries(capacityDraft)) {
      const n = parseFloat(raw)
      if (!Number.isFinite(n) || n < 0) { notify(`Enter valid hours for ${person}`, 'error'); return }
      next[person] = n
    }
    // Stored as a JSON string so it works whatever the value column's type is.
    const { error } = await supabase.from('studio_settings').upsert({ key: CAPACITY_SETTING_KEY, value: JSON.stringify(next), updated_at: new Date().toISOString() })
    if (error) { notify('Error saving capacity: ' + error.message, 'error'); return }
    setCapacityByPerson(next)
    setEditingCapacity(false)
  }

  if (!authorized) return <main style={{ background: '#0E1014', minHeight: '100vh' }} />

  const projectById = Object.fromEntries(projects.map(p => [p.id, p]))

  // ── The selected Year/Month/Week window ──────────────────────────────────
  // Every section on the page is scoped to it. The only exceptions say so
  // on the page: break-even (last 6 completed months of Xero costs) and
  // capacity (the next 4 weeks from today).
  //  • Hours (rings, billable split, project list hours) = time logged in the window.
  //  • Jobs (averages, rate, profit, quoted vs actual, rate tables) = jobs
  //    SHOT in the window, using all the time logged on each job — a job
  //    belongs to one period only, so it's never counted twice.
  //  • Turnaround = jobs first DELIVERED in the window.
  const { start: periodStart, end: periodEnd } = periodRange(granularity, periodOffset)
  const periodStartKey = localDateKey(periodStart)
  const periodEndKey = localDateKey(periodEnd)
  const inPeriod = (d: string | null | undefined) => !!d && d >= periodStartKey && d <= periodEndKey
  const periodEntries = entries.filter(e => inPeriod(e.entry_date))
  const periodJobIds = new Set(projects.filter(p => inPeriod(p.shoot_date)).map(p => p.id))
  const isCurrentPeriod = periodOffset === 0
  const periodWord = granularity === 'week' ? 'week' : granularity === 'month' ? 'month' : 'year'
  const periodLabel = isCurrentPeriod
    ? `This ${periodWord}`
    : granularity === 'week'
      ? `${periodStart.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} – ${periodEnd.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}`
      : granularity === 'month'
        ? periodStart.toLocaleDateString('en-NZ', { month: 'long', year: 'numeric' })
        : String(periodStart.getFullYear())
  const inPeriodText = isCurrentPeriod ? `this ${periodWord}` : `in ${periodLabel}`

  // Per-project Shooting and Editing hours (all time logged on each job).
  // The all-time version feeds capacity's edit estimates; the averages shown
  // use only the jobs shot in the selected window.
  const perProjectByPhase: Record<'Shooting' | 'Editing', Record<string, number>> = { Shooting: {}, Editing: {} }
  entries.forEach(e => {
    if (!e.project_id || (e.phase !== 'Shooting' && e.phase !== 'Editing')) return
    const bucket = perProjectByPhase[e.phase as 'Shooting' | 'Editing']
    bucket[e.project_id] = (bucket[e.project_id] || 0) + (Number(e.hours) || 0)
  })
  const avg = (arr: number[]) => arr.length ? arr.reduce((s, n) => s + n, 0) / arr.length : null
  const periodPhaseHours = (phase: 'Shooting' | 'Editing') =>
    Object.entries(perProjectByPhase[phase]).filter(([pid]) => periodJobIds.has(pid)).map(([, h]) => h)
  const periodShootHours = periodPhaseHours('Shooting')
  const periodEditHours = periodPhaseHours('Editing')
  const shootAvg = avg(periodShootHours)
  const editAvg = avg(periodEditHours)
  const shootJobCount = periodShootHours.length
  const editJobCount = periodEditHours.length

  // A project that hasn't been priced yet uses the rate-card estimate from
  // its own logged time (+ travel, + pre-production costs) as a stand-in
  // $ value, instead of being treated as $0 or excluded — same number the
  // project modal's "Suggested charge" box shows.
  const entriesByProject: Record<string, { phase: string; hours: number }[]> = {}
  entries.forEach(e => {
    if (!e.project_id) return
    ;(entriesByProject[e.project_id] ||= []).push({ phase: e.phase, hours: e.hours })
  })
  const effectiveAmount = (p: ProjectLite): number =>
    p.amount ?? computeSuggestedCost(entriesByProject[p.id] || [], p.travel_km, p.pre_production_cost)

  // Average hourly rate actually charged: total amount invoiced (or, for an
  // unpriced project, its rate-card estimate) on projects that have logged
  // Pre-Production/Shooting/Editing time, divided by that time — a blended
  // rate rather than an average of individual job rates.
  const perProjectPPSE: Record<string, number> = {}
  entries.forEach(e => {
    if (!e.project_id || !['Pre-Production', 'Shooting', 'Editing'].includes(e.phase)) return
    perProjectPPSE[e.project_id] = (perProjectPPSE[e.project_id] || 0) + (Number(e.hours) || 0)
  })
  let revenueForRate = 0
  let hoursForRate = 0
  let projectsForRate = 0
  Object.entries(perProjectPPSE).forEach(([pid, hours]) => {
    if (!periodJobIds.has(pid)) return
    const proj = projectById[pid]
    const amount = proj ? effectiveAmount(proj) : 0
    if (!proj || !amount || hours <= 0) return
    revenueForRate += amount
    hoursForRate += hours
    projectsForRate++
  })
  const avgHourlyRate = hoursForRate > 0 ? revenueForRate / hoursForRate : null

  // Turnaround — shoot date to first delivery, for every project that's
  // actually been delivered. Uses delivered_at (first delivery) rather than
  // redelivered_at, since a redelivery is a later update, not the original
  // turnaround.
  const turnaroundRows = projects
    .filter(p => p.shoot_date && p.delivered_at && inPeriod(localDateKey(new Date(p.delivered_at))))
    .map(p => ({
      id: p.id,
      title: p.title || p.address || 'Untitled project',
      deliveredAt: p.delivered_at as string,
      days: Math.round((new Date(p.delivered_at as string).getTime() - new Date(p.shoot_date + 'T00:00:00').getTime()) / 86400000),
    }))
    .filter(r => r.days >= 0)
    .sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt))
  const avgTurnaroundDays = avg(turnaroundRows.map(r => r.days))

  // ── Business stats (see src/lib/timeStats.ts for each formula) ──────────
  const statEntriesByProject: Record<string, EntryLite[]> = {}
  entries.forEach(e => { if (e.project_id) (statEntriesByProject[e.project_id] ||= []).push(e) })

  // Xero's monthly series ends with the current, part-finished month — leave
  // it out so half a month of costs doesn't skew the averages.
  const completedXeroMonths = xeroMonths ? xeroMonths.slice(0, -1) : []
  const breakEven = xeroMonths ? breakEvenRate(completedXeroMonths, entries) : null
  const costPerHour = breakEven ? breakEven.rate : null

  const jobs = jobRows(projects as any, statEntriesByProject as any, quoteByProject, p => effectiveAmount(p as any), costPerHour)
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''))

  // Jobs shot in the selected window. (Previously this was "every job shot
  // by the end of the window and not yet delivered", which pulled in every
  // old project that never had a delivery date set — so the week view
  // showed most of the year.)
  const periodJobs = jobs.filter(j => periodJobIds.has(j.id))
  const visibleJobs = periodJobs.slice(0, jobsShown)
  const losingJobs = periodJobs.filter(j => j.profit != null && j.profit < 0).length

  // Profit trend, matched to the view: week → the 10 weeks ending with the
  // selected week; month → each week of the selected month; year → each
  // month of the selected year.
  const trendBuckets: TrendBucket[] = []
  if (granularity === 'year') {
    for (let m = 0; m < 12; m++) {
      const s = new Date(periodStart.getFullYear(), m, 1)
      const e = new Date(periodStart.getFullYear(), m + 1, 0)
      trendBuckets.push({ start: localDateKey(s), end: localDateKey(e), label: s.toLocaleDateString('en-NZ', { month: 'short' }) })
    }
  } else if (granularity === 'month') {
    const s = mondayOf(periodStart)
    while (localDateKey(s) <= periodEndKey) {
      const e = new Date(s); e.setDate(e.getDate() + 6)
      // Clip the first/last week to the month so nothing outside it counts.
      const start = localDateKey(s) < periodStartKey ? periodStartKey : localDateKey(s)
      const end = localDateKey(e) > periodEndKey ? periodEndKey : localDateKey(e)
      trendBuckets.push({ start, end, label: new Date(start + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) })
      s.setDate(s.getDate() + 7)
    }
  } else {
    for (let i = 9; i >= 0; i--) {
      const s = new Date(periodStart); s.setDate(s.getDate() - i * 7)
      const e = new Date(s); e.setDate(e.getDate() + 6)
      trendBuckets.push({ start: localDateKey(s), end: localDateKey(e), label: s.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) })
    }
  }
  const profitTrendRows = costPerHour != null ? profitTrend(jobs, trendBuckets) : []
  const profitTrendMaxAbs = Math.max(1, ...profitTrendRows.map(w => Math.abs(w.profit)))
  const highlightBucket = granularity === 'week' ? trendBuckets.length - 1 : trendBuckets.findIndex(b => localDateKey(new Date()) >= b.start && localDateKey(new Date()) <= b.end)
  const trendTitle = granularity === 'week' ? 'Profit — week on week' : granularity === 'month' ? `Profit — week by week, ${periodStart.toLocaleDateString('en-NZ', { month: 'long', year: 'numeric' })}` : `Profit — month by month, ${periodStart.getFullYear()}`

  const quotedJobs = periodJobs.filter(j => j.overrun != null)
  const totalQuoted = quotedJobs.reduce((s, j) => s + (j.quotedTotal || 0), 0)
  const totalActualVsQuote = quotedJobs.reduce((s, j) => s + j.actualCore, 0)
  const overallOverrun = totalQuoted > 0 ? (totalActualVsQuote - totalQuoted) / totalQuoted : null

  const byClient = effectiveRateBy(periodJobs, 'client')
  const byJobType = effectiveRateBy(periodJobs, 'category')

  // Average editing hours per job type, from history — the fallback edit
  // estimate for upcoming jobs that have no quote or package.
  const avgEditByCategory: Record<string, number> = {}
  {
    const all: number[] = []
    const perCat: Record<string, number[]> = {}
    Object.entries(perProjectByPhase.Editing).forEach(([pid, h]) => {
      const cat = projectById[pid]?.category
      if (!cat || h <= 0) return
      ;(perCat[cat] ||= []).push(h); all.push(h)
    })
    Object.entries(perCat).forEach(([cat, arr]) => { avgEditByCategory[cat] = arr.reduce((s, n) => s + n, 0) / arr.length })
    if (all.length) avgEditByCategory['*'] = all.reduce((s, n) => s + n, 0) / all.length
  }

  // Hours logged on each project within the selected window, for the
  // project list below.
  const perProjectTotal: Record<string, number> = {}
  periodEntries.forEach(e => { if (e.project_id) perProjectTotal[e.project_id] = (perProjectTotal[e.project_id] || 0) + (Number(e.hours) || 0) })

  // Where each project stood during the window, so the list shows what was
  // being edited as well as what was shot:
  //  • Shot — shoot date in the window
  //  • Delivered — first delivered in the window
  //  • Editing — shot before the window and either had time logged in it, or
  //    was still undelivered (not archived) and shot within the 4 weeks before
  //    it. The 4-week limit keeps old projects that never had a delivery date
  //    set from showing up in every week.
  const EDITING_LOOKBACK_DAYS = 28
  const lookbackStart = new Date(periodStart); lookbackStart.setDate(lookbackStart.getDate() - EDITING_LOOKBACK_DAYS)
  const lookbackStartKey = localDateKey(lookbackStart)
  const projectStatus = (p: ProjectLite): 'Shot' | 'Editing' | 'Delivered' | null => {
    const deliveredKey = p.delivered_at ? localDateKey(new Date(p.delivered_at)) : null
    if (inPeriod(p.shoot_date)) return 'Shot'
    if (inPeriod(deliveredKey)) return 'Delivered'
    if (!p.shoot_date || p.shoot_date > periodEndKey) return perProjectTotal[p.id] > 0 ? 'Editing' : null
    if (perProjectTotal[p.id] > 0) return 'Editing'
    const undeliveredDuringWindow = !deliveredKey || deliveredKey > periodEndKey
    if (undeliveredDuringWindow && !p.archived && p.shoot_date >= lookbackStartKey) return 'Editing'
    return null
  }
  const statusById: Record<string, ReturnType<typeof projectStatus>> = Object.fromEntries(projects.map(p => [p.id, projectStatus(p)]))
  const editingCount = Object.values(statusById).filter(s => s === 'Editing').length

  const projectRows = [...projects]
    .filter(p => {
      if (!statusById[p.id]) return false
      if (!projectSearch.trim()) return true
      const q = projectSearch.toLowerCase()
      return (p.title || '').toLowerCase().includes(q) || (p.client || '').toLowerCase().includes(q) || (p.address || '').toLowerCase().includes(q)
    })
    .sort((a, b) => (b.shoot_date || '0000-00-00').localeCompare(a.shoot_date || '0000-00-00'))

  const projectTotalPages = Math.ceil(projectRows.length / PROJECT_PAGE_SIZE)
  const visibleProjectRows = projectsPage > 0
    ? projectRows.slice(projectsPage * PROJECT_PAGE_SIZE, projectsPage * PROJECT_PAGE_SIZE + PROJECT_PAGE_SIZE)
    : projectRows.slice(0, projectsExpanded ? PROJECT_PAGE_SIZE : PROJECT_DEFAULT_SHOWN)

  // The rings read against a 40h working week, same reference the dashboard
  // uses — scaled up for the month view so a half-logged month doesn't look
  // like a full one.
  const periodDays = Math.round((periodEnd.getTime() - periodStart.getTime()) / 86400000) + 1
  const ringRefHours = DEFAULT_WEEKLY_HOURS * (periodDays / 7)

  const people = Array.from(new Set([...teamRoster, ...periodEntries.map(e => e.person || ''), ...tracker.timers.map(t => t.person)].filter(Boolean)))
  const liveFor = (person: string) => tracker.timers.find(t => t.person === person)

  // Per-person, selected period's hours broken down by which project they
  // went to — the live timer's elapsed time (if any) is folded in as its
  // own project slice, but only while looking at the period that contains
  // right now; a live timer has no business padding out a past period's totals.
  const periodBreakdownFor = (person: string) => {
    const byProject: Record<string, number> = {}
    periodEntries.filter(e => e.person === person).forEach(e => {
      const key = e.project_id ? (projectById[e.project_id]?.title || projectById[e.project_id]?.address || 'Untitled project') : 'Internal / other'
      byProject[key] = (byProject[key] || 0) + (Number(e.hours) || 0)
    })
    const live = isCurrentPeriod ? liveFor(person) : undefined
    if (live) {
      const liveHours = (tracker.now - new Date(live.started_at).getTime()) / 3600000
      const key = live.project_id ? (projectById[live.project_id]?.title || projectById[live.project_id]?.address || 'Untitled project') : 'Internal / other'
      byProject[key] = (byProject[key] || 0) + liveHours
    }
    const segments = Object.entries(byProject).map(([label, hours]) => ({ label, hours })).sort((a, b) => b.hours - a.hours)
    const total = segments.reduce((s, seg) => s + seg.hours, 0)
    return { segments, total }
  }

  // Billable vs. non-billable for the selected period — a running timer counts
  // (as billable when it's on a project) only while viewing the current period.
  const billableFor = (person: string) => {
    const live = isCurrentPeriod ? liveFor(person) : undefined
    const liveHours = live ? (tracker.now - new Date(live.started_at).getTime()) / 3600000 : 0
    return billableSplit(periodEntries, person, liveHours, !!live?.project_id)
  }

  const capacityFor = (person: string) => capacityByPerson[person] ?? DEFAULT_WEEKLY_HOURS
  const teamWeeklyCapacity = teamRoster.reduce((s, person) => s + capacityFor(person), 0)
  const capacity = capacityWeeks(projects as any, statEntriesByProject as any, quoteByProject, avgEditByCategory, teamWeeklyCapacity)

  const GOOD = 'rgba(100,200,130,0.9)', BAD = 'rgba(210,90,90,0.9)', MUTED = 'rgba(200,194,187,0.4)'
  const panel = { background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7 }
  const sectionLabel = (text: string, right?: React.ReactNode) => (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
      <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>{text}</div>
      {right}
    </div>
  )
  const statCard = (value: string, caption: React.ReactNode, color = '#fff') => (
    <div style={{ ...panel, padding: '18px 20px' }}>
      <div style={{ fontSize: 22, fontWeight: 600, color }}>{value}</div>
      <div style={{ fontSize: 11, color: MUTED, marginTop: 4, lineHeight: 1.5 }}>{caption}</div>
    </div>
  )
  // A simple table: first column flexible, the rest fixed-width and right-aligned.
  type Col = { label: string; width: number }
  const table = (cols: Col[], rows: { key: string; cells: React.ReactNode[]; onClick?: () => void }[], empty: string) => (
    <div style={{ ...panel, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '9px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.3)' }}>
        {cols.map((c, i) => <span key={c.label} style={i === 0 ? { flex: 1, minWidth: 0 } : { width: c.width, flexShrink: 0, textAlign: 'right' as const }}>{c.label}</span>)}
      </div>
      {rows.length === 0 && <div style={{ padding: '14px 18px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>{empty}</div>}
      {rows.map((r, ri) => (
        <div key={r.key} onClick={r.onClick} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '11px 18px', borderBottom: ri < rows.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: r.onClick ? 'pointer' : 'default' }}>
          {r.cells.map((cell, i) => <span key={i} style={i === 0 ? { flex: 1, minWidth: 0, fontSize: 12, color: '#C8C2BB', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const } : { width: cols[i].width, flexShrink: 0, fontSize: 11, color: MUTED, textAlign: 'right' as const }}>{cell}</span>)}
        </div>
      ))}
    </div>
  )
  // Below every long list — caps it at 15 by default, expanding 15 at a time
  // rather than dumping the whole history in at once.
  const showMoreRow = (total: number, shown: number, setShown: React.Dispatch<React.SetStateAction<number>>, noun: string) => total > SHOW_MORE_STEP && (
    <div style={{ display: 'flex', justifyContent: 'center', marginTop: 10 }}>
      {shown < total ? (
        <button onClick={() => setShown(s => Math.min(total, s + SHOW_MORE_STEP))} style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 14px', fontSize: 11, color: '#C8C2BB', cursor: 'pointer', fontFamily: 'inherit' }}>
          + Show {Math.min(SHOW_MORE_STEP, total - shown)} more {noun} ({total - shown} left)
        </button>
      ) : (
        <button onClick={() => setShown(SHOW_MORE_STEP)} style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 14px', fontSize: 11, color: '#C8C2BB', cursor: 'pointer', fontFamily: 'inherit' }}>
          Show fewer
        </button>
      )}
    </div>
  )
  const pct = (n: number | null) => n == null ? '—' : `${n > 0 ? '+' : ''}${Math.round(n * 100)}%`
  const rateColor = (rate: number | null) => rate == null || costPerHour == null ? MUTED : rate >= costPerHour ? GOOD : BAD

  return (
    <main style={{ background: '#0E1014', minHeight: '100vh', fontFamily: 'Geist, sans-serif', color: '#C8C2BB', fontSize: 13, display: 'flex' }}>
      <ToastHost />
      <ConfirmHost />
      <StudioSidebar active="time-tracking" />
      <div className="ec-studio-main" style={{ flex: 1, overflowX: 'hidden', minWidth: 0 }}>

        {/* TOPBAR */}
        <div className="ec-toolbar-wrap" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 28px', height: 57, borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F', position: 'sticky', top: 0, zIndex: 20 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Time Tracking</div>
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 28, color: 'rgba(200,194,187,0.3)', fontSize: 12 }}>Loading...</div>
        ) : (
          <div style={{ padding: 28, display: 'flex', flexDirection: 'column', gap: 28 }}>

            {/* LANDING RINGS — week by default, roll up to month or year */}
            {people.length > 0 && (
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' as const, gap: 10, marginBottom: 14 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <button onClick={() => setPeriodOffset(o => o - 1)} style={{ background: 'transparent', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, width: 24, height: 24, color: 'rgba(200,194,187,0.5)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, lineHeight: 1 }}>‹</button>
                    <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>{periodLabel}</div>
                    <button onClick={() => setPeriodOffset(o => o + 1)} style={{ background: 'transparent', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, width: 24, height: 24, color: 'rgba(200,194,187,0.5)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, lineHeight: 1 }}>›</button>
                    {!isCurrentPeriod && <button onClick={() => setPeriodOffset(0)} style={{ background: 'transparent', border: 'none', color: 'rgba(100,150,220,0.8)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase' }}>Jump to this {periodWord}</button>}
                  </div>
                  <div style={{ display: 'flex', gap: 3, background: 'rgba(200,194,187,0.05)', borderRadius: 6, padding: 3 }}>
                    {(['year', 'month', 'week'] as const).map(g => (
                      <button key={g} onClick={() => setGranularity(g)} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 14px', borderRadius: 4, border: 'none', background: granularity === g ? '#C8C2BB' : 'transparent', color: granularity === g ? '#111' : 'rgba(200,194,187,0.5)', cursor: 'pointer', fontFamily: 'inherit', fontWeight: granularity === g ? 600 : 400 }}>{g}</button>
                    ))}
                  </div>
                </div>
                {granularity !== 'year' && (
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '22px 18px', display: 'flex', justifyContent: 'center', flexWrap: 'wrap' as const, gap: 32 }}>
                  {people.map(person => {
                    const { segments, total } = periodBreakdownFor(person)
                    const live = isCurrentPeriod ? liveFor(person) : undefined
                    const size = 108, stroke = 11
                    const r = size / 2 - stroke
                    const c = 2 * Math.PI * r
                    // The ring reads against a full working week (scaled up for
                    // the month view), not against the person's own total — so
                    // a quiet week looks mostly empty rather than always full.
                    const fillFrac = ringRefHours > 0 ? Math.min(1, total / ringRefHours) : 0
                    let cumulative = 0
                    return (
                      <div key={person} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, width: 180 }}>
                        <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
                          <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
                            <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(200,194,187,0.08)" strokeWidth={stroke} />
                            {total > 0 && segments.map((seg, i) => {
                              const shareOfTotal = seg.hours / total
                              const dash = shareOfTotal * fillFrac * c
                              const offset = c - cumulative * c
                              cumulative += shareOfTotal * fillFrac
                              const color = seg.label === 'Internal / other' ? INTERNAL_RING_COLOR : RING_SEGMENT_COLORS[i % RING_SEGMENT_COLORS.length]
                              return <circle key={seg.label} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeDasharray={`${dash} ${c - dash}`} strokeDashoffset={offset} style={{ transition: 'stroke-dashoffset 0.3s' }} />
                            })}
                          </svg>
                          <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                            <div style={{ fontSize: 17, fontWeight: 600, color: '#fff' }}>{total.toFixed(1)}h</div>
                            <div style={{ fontSize: 8.5, color: 'rgba(200,194,187,0.35)', marginTop: 1 }}>of {ringRefHours.toFixed(0)}h</div>
                          </div>
                          {live && <span style={{ position: 'absolute', top: -2, right: -2, width: 9, height: 9, borderRadius: '50%', background: 'rgba(210,90,90,0.9)', boxShadow: '0 0 6px rgba(210,90,90,0.8)', border: '2px solid #1A1F28' }} />}
                        </div>
                        <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.55)', textAlign: 'center' as const }}>{person}{live && <span style={{ color: 'rgba(210,90,90,0.85)', display: 'block', fontSize: 9 }}>tracking now</span>}</div>
                        {(() => {
                          const b = billableFor(person)
                          if (b.billable + b.nonBillable <= 0) return null
                          return (
                            <div style={{ width: '100%' }}>
                              <div style={{ display: 'flex', height: 4, borderRadius: 2, overflow: 'hidden', background: 'rgba(200,194,187,0.08)', marginBottom: 4 }}>
                                <div style={{ width: `${(b.pct || 0) * 100}%`, background: 'rgba(100,200,130,0.7)' }} />
                              </div>
                              <div style={{ fontSize: 9.5, color: MUTED, textAlign: 'center' as const }}>{b.billable.toFixed(1)}h billable · {b.nonBillable.toFixed(1)}h non-billable · <span style={{ color: (b.pct || 0) >= 0.7 ? GOOD : 'rgba(210,175,80,0.9)' }}>{Math.round((b.pct || 0) * 100)}%</span></div>
                            </div>
                          )
                        })()}
                        {segments.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, width: '100%' }}>
                            {segments.slice(0, 5).map((seg, i) => {
                              const color = seg.label === 'Internal / other' ? INTERNAL_RING_COLOR : RING_SEGMENT_COLORS[i % RING_SEGMENT_COLORS.length]
                              return (
                                <div key={seg.label} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10, color: 'rgba(200,194,187,0.5)' }}>
                                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: color, flexShrink: 0 }} />
                                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>{seg.label}</span>
                                  <span style={{ flexShrink: 0, color: 'rgba(200,194,187,0.4)' }}>{seg.hours.toFixed(1)}h</span>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
                )}
              </div>
            )}

            {/* AVERAGES — shoot and edit time across every job, plus the blended rate charged */}
            <div>
              {sectionLabel('Average shoot & edit time', <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>Jobs shot {inPeriodText}</span>)}
              <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 14 }}>
                {statCard(shootAvg !== null ? `${shootAvg.toFixed(1)}h` : '—', shootJobCount > 0 ? <>Average shoot time · {shootJobCount} job{shootJobCount !== 1 ? 's' : ''}</> : `No shoot time logged on jobs shot ${inPeriodText}`)}
                {statCard(editAvg !== null ? `${editAvg.toFixed(1)}h` : '—', editJobCount > 0 ? <>Average edit time · {editJobCount} job{editJobCount !== 1 ? 's' : ''}</> : `No edit time logged on jobs shot ${inPeriodText}`)}
                {statCard(avgHourlyRate !== null ? `$${avgHourlyRate.toFixed(0)}/hr` : '—', projectsForRate > 0 ? <>Average rate charged, Pre-Production + Shoot + Edit · across {projectsForRate} job{projectsForRate !== 1 ? 's' : ''}</> : `No priced jobs with logged time shot ${inPeriodText}`, rateColor(avgHourlyRate))}
                {breakEven
                  ? statCard(`$${breakEven.rate.toFixed(0)}/hr`, <>Break-even rate — Xero costs {money(breakEven.avgMonthlyCosts)}/mo ÷ {breakEven.avgMonthlyBillableHours.toFixed(0)} billable hrs/mo, rolling {breakEven.fromLabel.split(' ')[0]}–{breakEven.toLabel.split(' ')[0]} (not tied to the period selected). Every billable hour needs to earn at least this.</>)
                  : statCard('—', xeroNote || (xeroMonths ? 'No billable hours logged in the last 6 completed months' : 'Loading costs from Xero...'))}
              </div>
            </div>

            {/* TURNAROUND — one figure, shoot date to first delivery */}
            <div>
              {sectionLabel('Turnaround — shoot to delivery', <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{periodLabel}</span>)}
              {statCard(avgTurnaroundDays !== null ? `${avgTurnaroundDays.toFixed(1)} days` : '—', turnaroundRows.length > 0 ? `Average, across ${turnaroundRows.length} job${turnaroundRows.length !== 1 ? 's' : ''} delivered ${inPeriodText}` : `No jobs delivered ${inPeriodText}`)}
            </div>

            {/* CAPACITY — booked work vs. available hours, next 4 weeks. Only
                means anything against "right now", so only this week shows it. */}
            {granularity === 'week' && isCurrentPeriod && (
            <div>
              {sectionLabel('Capacity — next 4 weeks', editingCapacity ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' as const }}>
                  {teamRoster.map(person => (
                    <label key={person} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: MUTED }}>
                      {person.split(' ')[0]}
                      <input type="number" min="0" step="1" value={capacityDraft[person] ?? ''} onChange={e => setCapacityDraft(d => ({ ...d, [person]: e.target.value }))} style={{ width: 52, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '4px 6px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                      h/wk
                    </label>
                  ))}
                  <button onClick={saveCapacity} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '5px 10px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>Save</button>
                  <button onClick={() => setEditingCapacity(false)} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '5px 10px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.15)', color: MUTED, background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
                </div>
              ) : (
                <button onClick={() => { setCapacityDraft(Object.fromEntries(teamRoster.map(p => [p, String(capacityFor(p))]))); setEditingCapacity(true) }} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '5px 10px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.15)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>
                  {teamRoster.map(p => `${p.split(' ')[0]} ${capacityFor(p)}h`).join(' · ')} / week — edit
                </button>
              ))}
              <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 14 }}>
                {capacity.map((w, i) => {
                  const full = (w.pct || 0) >= 1, busy = (w.pct || 0) >= 0.8
                  return (
                    <div key={w.start} style={{ ...panel, padding: '16px 18px' }}>
                      <div style={{ fontSize: 10, color: MUTED, marginBottom: 8 }}>{i === 0 ? 'This week' : `Week of ${w.label}`}</div>
                      <div style={{ fontSize: 20, fontWeight: 600, color: '#fff' }}>{w.booked.toFixed(0)}h <span style={{ fontSize: 12, fontWeight: 400, color: 'rgba(200,194,187,0.35)' }}>of {w.capacity}h</span></div>
                      <div style={{ height: 4, background: 'rgba(200,194,187,0.08)', borderRadius: 2, margin: '8px 0 6px' }}>
                        <div style={{ height: '100%', width: `${Math.min(100, (w.pct || 0) * 100)}%`, background: full ? BAD : busy ? 'rgba(210,175,80,0.8)' : GOOD, borderRadius: 2 }} />
                      </div>
                      <div style={{ fontSize: 10.5, color: full ? BAD : MUTED }}>{w.free >= 0 ? `${w.free.toFixed(0)}h free` : `${Math.abs(w.free).toFixed(0)}h over`} · {w.jobs} job{w.jobs !== 1 ? 's' : ''}</div>
                    </div>
                  )
                })}
              </div>
              <div style={{ fontSize: 10.5, color: 'rgba(200,194,187,0.3)', marginTop: 8, lineHeight: 1.6 }}>Work still to do on undelivered jobs: quoted (or package) hours minus hours already logged, with shooting in the shoot week and editing the week after (or the delivery-due week). Jobs with no quote use the booked shoot window plus your average edit time for that job type. Internal time isn't included.</div>
            </div>
            )}

            {/* PROFIT — WEEK ON WEEK, with the quoted-vs-actual overall figure alongside it
                (quoted vs. actual only makes sense as a roll-up, so it sits
                out the weekly view) */}
            {(profitTrendRows.length > 0 || (granularity !== 'week' && quotedJobs.length > 0)) && (
              <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' as const, alignItems: 'flex-start' }}>
                {profitTrendRows.length > 0 && (
                  <div style={{ flex: '1 1 500px', minWidth: 0, maxWidth: 760 }}>
                    {sectionLabel(trendTitle)}
                    <div style={{ ...panel, padding: '22px 20px 16px', overflowX: 'auto' }}>
                      <div style={{ display: 'flex', gap: 10, minWidth: profitTrendRows.length * 50 }}>
                        {profitTrendRows.map((w, i) => {
                          const chartH = 96
                          const barH = w.profit !== 0 ? Math.max(3, (Math.abs(w.profit) / profitTrendMaxAbs) * chartH) : 0
                          const color = w.profit >= 0 ? GOOD : BAD
                          const isCurrent = i === highlightBucket
                          return (
                            <div key={w.start} style={{ flex: 1, minWidth: 50, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                              <div style={{ height: chartH, width: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center' }}>
                                {w.profit > 0 && (
                                  <>
                                    <div style={{ fontSize: 10, color, marginBottom: 4, whiteSpace: 'nowrap' as const }}>{money(w.profit)}</div>
                                    <div style={{ width: 28, height: barH, background: color, borderRadius: '4px 4px 0 0' }} />
                                  </>
                                )}
                              </div>
                              <div style={{ width: '100%', height: 1, background: 'rgba(200,194,187,0.18)', flexShrink: 0 }} />
                              <div style={{ height: chartH, width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                                {w.profit < 0 && (
                                  <>
                                    <div style={{ width: 28, height: barH, background: color, borderRadius: '0 0 4px 4px' }} />
                                    <div style={{ fontSize: 10, color, marginTop: 4, whiteSpace: 'nowrap' as const }}>{money(w.profit)}</div>
                                  </>
                                )}
                                {w.profit === 0 && <div style={{ fontSize: 10, color: MUTED, marginTop: 4 }}>{w.jobs > 0 ? '$0' : '—'}</div>}
                              </div>
                              <div style={{ fontSize: 9.5, color: isCurrent ? '#fff' : MUTED, marginTop: 10, fontWeight: isCurrent ? 600 : 400, whiteSpace: 'nowrap' as const }}>{w.label}</div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                    <div style={{ fontSize: 10.5, color: 'rgba(200,194,187,0.3)', marginTop: 8, lineHeight: 1.6 }}>Profit by the {granularity === 'year' ? 'month' : 'week'} each job shot, using the same figures as "Profit per job" below (amount charged − hours logged × the break-even rate). A {granularity === 'year' ? 'month' : 'week'} with no shoot shows a dash; a scheduled shoot that hasn't happened yet isn't counted.</div>
                  </div>
                )}
                {granularity !== 'week' && (
                <div style={{ flex: '0 1 230px', minWidth: 200 }}>
                  {sectionLabel('Quoted vs. actual', <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{periodLabel}</span>)}
                  {statCard(pct(overallOverrun), `${totalActualVsQuote.toFixed(0)}h worked vs ${totalQuoted.toFixed(0)}h quoted, ${quotedJobs.length} job${quotedJobs.length !== 1 ? 's' : ''}`, overallOverrun == null ? '#fff' : overallOverrun > 0.1 ? BAD : GOOD)}
                </div>
                )}
              </div>
            )}

            {/* QUOTED VS ACTUAL — job list (monthly/yearly roll-up only) */}
            {granularity !== 'week' && (
            <div>
              {sectionLabel('Quoted vs. actual hours', <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{periodLabel}</span>)}
              {table(
                [{ label: 'Job', width: 0 }, { label: 'Type', width: 110 }, { label: 'Quoted', width: 70 }, { label: 'Actual', width: 70 }, { label: 'Over / under', width: 85 }, { label: 'Cost of overrun', width: 100 }],
                quotedJobs.slice(0, quotedShown).map(j => ({
                  key: j.id,
                  onClick: () => router.push(`/portal/studio/projects?open=${j.id}`),
                  cells: [
                    <>{j.title}{j.quoted?.source === 'package' && <span style={{ color: 'rgba(200,194,187,0.3)' }}> · package est.</span>}</>,
                    j.category,
                    `${(j.quotedTotal || 0).toFixed(1)}h`,
                    `${j.actualCore.toFixed(1)}h`,
                    <span style={{ color: (j.overrun || 0) > 0.1 ? BAD : GOOD }}>{pct(j.overrun)}</span>,
                    costPerHour != null && j.actualCore > (j.quotedTotal || 0) ? money((j.actualCore - (j.quotedTotal || 0)) * costPerHour) : '—',
                  ],
                })),
                `No jobs shot ${inPeriodText} with a quote or package and logged time`,
              )}
              {showMoreRow(quotedJobs.length, quotedShown, setQuotedShown, 'jobs')}
              <div style={{ fontSize: 10.5, color: 'rgba(200,194,187,0.3)', marginTop: 8, lineHeight: 1.6 }}>Quoted = shoot + edit + pre-production hours on the job's quote, or the standard hours for its package. Actual = Pre-Production, Shooting and Editing hours logged.</div>
            </div>
            )}

            {/* EFFECTIVE RATE BY JOB TYPE */}
            <div>
              {sectionLabel('Effective rate by job type', <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{periodLabel}</span>)}
              {table(
                [{ label: 'Job type', width: 0 }, { label: 'Jobs', width: 50 }, { label: 'Hours', width: 65 }, { label: 'Charged', width: 90 }, { label: '$/hr', width: 60 }, { label: 'Profit', width: 85 }],
                byJobType.map(r => ({
                  key: r.name,
                  cells: [r.name, r.jobs, `${r.hours.toFixed(1)}h`, money(r.revenue), <span style={{ color: rateColor(r.rate), fontWeight: 500 }}>{r.rate != null ? `$${r.rate.toFixed(0)}` : '—'}</span>, <span style={{ color: r.profit == null ? MUTED : r.profit >= 0 ? GOOD : BAD }}>{r.profit != null ? money(r.profit) : '—'}</span>],
                })),
                `No jobs shot ${inPeriodText} with logged time`,
              )}
              <div style={{ fontSize: 10.5, color: 'rgba(200,194,187,0.3)', marginTop: 8, lineHeight: 1.6 }}>Effective rate = amount charged ÷ all hours logged on those jobs (every phase). Green is above break-even, red below. Only jobs with time logged are counted.</div>
            </div>

            {/* PROFIT PER JOB */}
            <div>
              {sectionLabel(`Profit per job${losingJobs > 0 ? ` — ${losingJobs} below break-even` : ''}`, <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{periodLabel}</span>)}
              {table(
                [{ label: 'Job', width: 0 }, { label: 'Client', width: 130 }, { label: 'Charged', width: 80 }, { label: 'Hours', width: 55 }, { label: '$/hr', width: 55 }, { label: 'Profit', width: 80 }, { label: 'Margin', width: 55 }],
                visibleJobs.map(j => ({
                  key: j.id,
                  onClick: () => router.push(`/portal/studio/projects?open=${j.id}`),
                  cells: [
                    j.title,
                    j.client,
                    <>{money(j.revenue)}{j.estimated && <span title="Not priced yet — rate-card estimate" style={{ color: 'rgba(210,175,80,0.8)' }}> est.</span>}</>,
                    `${j.hours.toFixed(1)}h`,
                    <span style={{ color: rateColor(j.rate) }}>{j.rate != null ? `$${j.rate.toFixed(0)}` : '—'}</span>,
                    <span style={{ color: j.profit == null ? MUTED : j.profit >= 0 ? GOOD : BAD, fontWeight: 500 }}>{j.profit != null ? money(j.profit) : '—'}</span>,
                    j.margin != null ? `${Math.round(j.margin * 100)}%` : '—',
                  ],
                })),
                `No jobs shot ${inPeriodText} with logged time`,
              )}
              {showMoreRow(periodJobs.length, jobsShown, setJobsShown, 'jobs')}
              <div style={{ fontSize: 10.5, color: 'rgba(200,194,187,0.3)', marginTop: 8, lineHeight: 1.6 }}>Profit = amount charged − every hour logged on the job × the break-even rate{costPerHour != null ? ` ($${costPerHour.toFixed(0)}/hr)` : ''}, i.e. the job's fair share of wages, rent, gear and every other cost in Xero. Above $0 the job made money after covering its share of running the studio.</div>
            </div>

            {/* EFFECTIVE RATE BY CLIENT */}
            <div>
              {sectionLabel('Effective rate by client', <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{periodLabel}</span>)}
              {table(
                [{ label: 'Client', width: 0 }, { label: 'Jobs', width: 50 }, { label: 'Hours', width: 65 }, { label: 'Charged', width: 90 }, { label: '$/hr', width: 60 }, { label: 'Profit', width: 85 }],
                byClient.slice(0, clientRateShown).map(r => ({
                  key: r.name,
                  cells: [r.name, r.jobs, `${r.hours.toFixed(1)}h`, money(r.revenue), <span style={{ color: rateColor(r.rate), fontWeight: 500 }}>{r.rate != null ? `$${r.rate.toFixed(0)}` : '—'}</span>, <span style={{ color: r.profit == null ? MUTED : r.profit >= 0 ? GOOD : BAD }}>{r.profit != null ? money(r.profit) : '—'}</span>],
                })),
                `No jobs shot ${inPeriodText} with logged time`,
              )}
              {showMoreRow(byClient.length, clientRateShown, setClientRateShown, 'clients')}
              <div style={{ fontSize: 10.5, color: 'rgba(200,194,187,0.3)', marginTop: 8, lineHeight: 1.6 }}>Effective rate = amount charged ÷ all hours logged on those jobs (every phase). Green is above break-even, red below. Only jobs with time logged are counted.</div>
            </div>

            {/* ALL PROJECTS — one line each, click through to that project's history */}
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
                <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>Projects — {projectRows.length} <span style={{ color: 'rgba(200,194,187,0.35)' }}>· {periodLabel}{editingCount > 0 ? ` · ${editingCount} in editing` : ''}</span></div>
                <input value={projectSearch} onChange={e => setProjectSearch(e.target.value)} placeholder="Search..." style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 10px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: 180 }} />
              </div>
              <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden' }}>
                {visibleProjectRows.length === 0 ? (
                  <div style={{ padding: '20px 18px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>No projects found</div>
                ) : visibleProjectRows.map((p, i) => (
                  <div
                    key={p.id}
                    onClick={() => router.push(`/portal/studio/projects?open=${p.id}&tab=history`)}
                    style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '11px 18px', borderBottom: i < visibleProjectRows.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: 'pointer' }}
                  >
                    <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: '#C8C2BB', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>{p.title || p.address || 'Untitled project'}</span>
                    <span style={{ width: 140, flexShrink: 0, fontSize: 11, color: 'rgba(200,194,187,0.4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>{p.client}</span>
                    <span style={{ width: 90, flexShrink: 0, fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>{p.category}</span>
                    {statusById[p.id] && <span style={{ flexShrink: 0, width: 64, textAlign: 'center' as const, fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '2px 7px', borderRadius: 2, background: statusById[p.id] === 'Editing' ? 'rgba(160,100,220,0.15)' : statusById[p.id] === 'Delivered' ? 'rgba(100,200,130,0.12)' : 'rgba(100,150,220,0.15)', color: statusById[p.id] === 'Editing' ? 'rgba(190,150,240,0.9)' : statusById[p.id] === 'Delivered' ? 'rgba(120,210,150,0.9)' : 'rgba(140,180,240,0.9)' }}>{statusById[p.id]}</span>}
                    {p.archived && <span style={{ flexShrink: 0, fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '2px 7px', borderRadius: 2, background: 'rgba(200,194,187,0.06)', color: 'rgba(200,194,187,0.35)' }}>Archived</span>}
                    <span style={{ width: 90, flexShrink: 0, fontSize: 11, color: 'rgba(200,194,187,0.35)', textAlign: 'right' as const }}>{p.shoot_date ? new Date(p.shoot_date + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : 'No shoot date'}</span>
                    <span style={{ width: 60, flexShrink: 0, fontSize: 12, fontWeight: 500, color: '#C8C2BB', textAlign: 'right' as const }} title={`Hours logged ${inPeriodText}`}>{(perProjectTotal[p.id] || 0).toFixed(1)}h</span>
                  </div>
                ))}
              </div>
              {projectRows.length > PROJECT_DEFAULT_SHOWN && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 14, marginTop: 12 }}>
                  {projectsPage === 0 && !projectsExpanded ? (
                    <button onClick={() => setProjectsExpanded(true)} style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 14px', fontSize: 11, color: '#C8C2BB', cursor: 'pointer', fontFamily: 'inherit' }}>
                      + Show more (up to {Math.min(PROJECT_PAGE_SIZE, projectRows.length)})
                    </button>
                  ) : (
                    <>
                      <button
                        onClick={() => projectsPage > 0 ? setProjectsPage(p => p - 1) : setProjectsExpanded(false)}
                        style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 14px', fontSize: 11, color: '#C8C2BB', cursor: 'pointer', fontFamily: 'inherit' }}
                      >
                        {projectsPage > 0 ? '‹ Newer' : 'Show fewer'}
                      </button>
                      {projectRows.length > PROJECT_PAGE_SIZE && (
                        <>
                          <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.35)' }}>Page {projectsPage + 1} of {projectTotalPages}</span>
                          {projectsPage < projectTotalPages - 1 && (
                            <button onClick={() => setProjectsPage(p => p + 1)} style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 14px', fontSize: 11, color: '#C8C2BB', cursor: 'pointer', fontFamily: 'inherit' }}>
                              Older ›
                            </button>
                          )}
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  )
}
