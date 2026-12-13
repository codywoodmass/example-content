'use client'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import StudioSidebar from '../../StudioSidebar'
import { notify, ToastHost, ConfirmHost } from '@/lib/notify'
import { localDateKey } from '@/lib/time'
import { useTimeTracking, mondayOf, sweepCompletedShoots } from '@/lib/timeTracking'
import { computeSuggestedCost } from '@/lib/rateCard'

type ProjectLite = { id: string; title: string; client: string; address: string; category: string; shoot_date: string | null; shoot_window_start: string | null; shoot_window_end: string | null; archived: boolean; stage: string; amount: number | null; delivered_at: string | null; travel_km: number | null; pre_production_cost: number | null }
type EntryLite = { project_id: string | null; phase: string; hours: number; entry_date: string }
type WeekEntryLite = { person: string | null; project_id: string | null; hours: number }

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
  const [weekEntries, setWeekEntries] = useState<WeekEntryLite[]>([])
  const [teamRoster, setTeamRoster] = useState<string[]>([])
  const [projectSearch, setProjectSearch] = useState('')
  const [projectsExpanded, setProjectsExpanded] = useState(false)
  const [projectsPage, setProjectsPage] = useState(0)
  // 0 = this week, -1 = last week, +1 = next week, etc. — lets Cody and Fin
  // click back/forward to compare different weeks' stats.
  const [weekOffset, setWeekOffset] = useState(0)

  useEffect(() => { if (authorized) loadAll() }, [authorized])
  useEffect(() => { if (authorized) loadWeekEntries(weekOffset) }, [authorized, weekOffset])
  useEffect(() => { setProjectsExpanded(false); setProjectsPage(0) }, [projectSearch])

  function weekRange(offset: number) {
    const start = mondayOf(new Date())
    start.setDate(start.getDate() + offset * 7)
    const end = new Date(start)
    end.setDate(end.getDate() + 6)
    return { start, end }
  }

  async function loadAll() {
    setLoading(true)
    const [projRes, entryRes, teamRes] = await Promise.all([
      // Deliberately no `.eq('archived', ...)` filter — this page's whole
      // point is a complete history, archived projects included.
      supabase.from('projects1').select('id, title, client, address, category, shoot_date, shoot_window_start, shoot_window_end, archived, stage, amount, delivered_at, travel_km, pre_production_cost'),
      supabase.from('time_entries').select('project_id, phase, hours, entry_date'),
      // The full active roster, not just whoever happens to have hours
      // logged already — otherwise someone with nothing tracked yet for the
      // selected week (e.g. Fin hasn't started his day) just silently
      // disappears from the "This week" rings instead of showing at 0h.
      supabase.from('team1').select('name').eq('active', true),
    ])
    if (projRes.error) notify('Could not load projects: ' + projRes.error.message, 'error')
    if (entryRes.error) notify('Could not load time entries: ' + entryRes.error.message, 'error')
    if (teamRes.error) notify('Could not load the team roster: ' + teamRes.error.message, 'error')
    setProjects(projRes.data || [])
    setEntries(entryRes.data || [])
    setTeamRoster((teamRes.data || []).map((t: any) => t.name).filter(Boolean))
    setLoading(false)
    // No cron job in this app, so a completed shoot only gets its hours
    // logged once some studio page happens to load — this page is one of
    // the ones checked in on regularly, so it doubles as that trigger.
    const logged = await sweepCompletedShoots(projRes.data || [])
    if (logged) {
      const { data } = await supabase.from('time_entries').select('project_id, phase, hours, entry_date')
      setEntries(data || [])
      loadWeekEntries(weekOffset)
    }
  }

  async function loadWeekEntries(offset: number) {
    const { start, end } = weekRange(offset)
    // Time tracking only ever belongs to Cody or Fin now — never left
    // unassigned — so `person` here is always a real name.
    const { data, error } = await supabase.from('time_entries').select('person, project_id, hours').gte('entry_date', localDateKey(start)).lte('entry_date', localDateKey(end))
    if (error) notify('Could not load that week\'s entries: ' + error.message, 'error')
    setWeekEntries(data || [])
  }

  if (!authorized) return <main style={{ background: '#0E1014', minHeight: '100vh' }} />

  const projectById = Object.fromEntries(projects.map(p => [p.id, p]))

  // Per-project Shooting and Editing hours, kept separate and split Property
  // vs. every other category — "how long does a typical job actually take
  // to shoot, and separately to edit", by job type.
  const perProjectByPhase: Record<'Shooting' | 'Editing', Record<string, number>> = { Shooting: {}, Editing: {} }
  entries.forEach(e => {
    if (!e.project_id || (e.phase !== 'Shooting' && e.phase !== 'Editing')) return
    const bucket = perProjectByPhase[e.phase as 'Shooting' | 'Editing']
    bucket[e.project_id] = (bucket[e.project_id] || 0) + (Number(e.hours) || 0)
  })
  const avg = (arr: number[]) => arr.length ? arr.reduce((s, n) => s + n, 0) / arr.length : null
  const splitByCategory = (bucket: Record<string, number>) => {
    const property: number[] = []
    const other: number[] = []
    Object.entries(bucket).forEach(([pid, hours]) => {
      const proj = projectById[pid]
      if (!proj) return
      ;(proj.category === 'Property' ? property : other).push(hours)
    })
    return { property, other }
  }
  const shootSplit = splitByCategory(perProjectByPhase.Shooting)
  const editSplit = splitByCategory(perProjectByPhase.Editing)
  const propertyShootAvg = avg(shootSplit.property)
  const otherShootAvg = avg(shootSplit.other)
  const propertyEditAvg = avg(editSplit.property)
  const otherEditAvg = avg(editSplit.other)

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
    .filter(p => p.shoot_date && p.delivered_at)
    .map(p => ({
      id: p.id,
      title: p.title || p.address || 'Untitled project',
      deliveredAt: p.delivered_at as string,
      days: Math.round((new Date(p.delivered_at as string).getTime() - new Date(p.shoot_date + 'T00:00:00').getTime()) / 86400000),
    }))
    .filter(r => r.days >= 0)
    .sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt))
  const avgTurnaroundDays = avg(turnaroundRows.map(r => r.days))
  const recentTurnaround = turnaroundRows.slice(-12)
  const maxTurnaroundDays = Math.max(1, ...recentTurnaround.map(r => r.days))

  // Per-client lifetime hours vs. spend — every hour ever logged against
  // any of that client's projects, next to the total amount billed to them.
  const perClientHours: Record<string, number> = {}
  entries.forEach(e => {
    if (!e.project_id) return
    const proj = projectById[e.project_id]
    if (!proj) return
    const client = proj.client || 'Unknown client'
    perClientHours[client] = (perClientHours[client] || 0) + (Number(e.hours) || 0)
  })
  const perClientSpend: Record<string, number> = {}
  const perClientProjectCount: Record<string, number> = {}
  projects.forEach(p => {
    const client = p.client || 'Unknown client'
    perClientSpend[client] = (perClientSpend[client] || 0) + effectiveAmount(p)
    perClientProjectCount[client] = (perClientProjectCount[client] || 0) + 1
  })
  const clientRows = Array.from(new Set([...Object.keys(perClientHours), ...Object.keys(perClientSpend)]))
    .map(client => {
      const hours = perClientHours[client] || 0
      const spend = perClientSpend[client] || 0
      return { client, hours, spend, projectCount: perClientProjectCount[client] || 0, rate: hours > 0 ? spend / hours : null }
    })
    .filter(r => r.hours > 0 || r.spend > 0)
    .sort((a, b) => b.hours - a.hours)

  // Per-project total across every phase, for the project list below.
  const perProjectTotal: Record<string, number> = {}
  entries.forEach(e => { if (e.project_id) perProjectTotal[e.project_id] = (perProjectTotal[e.project_id] || 0) + (Number(e.hours) || 0) })

  const projectRows = [...projects]
    .filter(p => {
      if (!projectSearch.trim()) return true
      const q = projectSearch.toLowerCase()
      return (p.title || '').toLowerCase().includes(q) || (p.client || '').toLowerCase().includes(q) || (p.address || '').toLowerCase().includes(q)
    })
    .sort((a, b) => (b.shoot_date || '0000-00-00').localeCompare(a.shoot_date || '0000-00-00'))

  const projectTotalPages = Math.ceil(projectRows.length / PROJECT_PAGE_SIZE)
  const visibleProjectRows = projectsPage > 0
    ? projectRows.slice(projectsPage * PROJECT_PAGE_SIZE, projectsPage * PROJECT_PAGE_SIZE + PROJECT_PAGE_SIZE)
    : projectRows.slice(0, projectsExpanded ? PROJECT_PAGE_SIZE : PROJECT_DEFAULT_SHOWN)

  const people = Array.from(new Set([...teamRoster, ...weekEntries.map(w => w.person || ''), ...tracker.timers.map(t => t.person)].filter(Boolean)))
  const liveFor = (person: string) => tracker.timers.find(t => t.person === person)

  const { start: weekStart, end: weekEnd } = weekRange(weekOffset)
  const weekLabel = weekOffset === 0 ? 'This week' : `${weekStart.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} – ${weekEnd.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}`

  // Per-person, selected week's hours broken down by which project they
  // went to — the live timer's elapsed time (if any) is folded in as its
  // own project slice, but only while looking at the current week; a live
  // timer has no business padding out last week's or next week's totals.
  const weeklyBreakdownFor = (person: string) => {
    const byProject: Record<string, number> = {}
    weekEntries.filter(e => e.person === person).forEach(e => {
      const key = e.project_id ? (projectById[e.project_id]?.title || projectById[e.project_id]?.address || 'Untitled project') : 'Internal / other'
      byProject[key] = (byProject[key] || 0) + (Number(e.hours) || 0)
    })
    const live = weekOffset === 0 ? liveFor(person) : undefined
    if (live) {
      const liveHours = (tracker.now - new Date(live.started_at).getTime()) / 3600000
      const key = live.project_id ? (projectById[live.project_id]?.title || projectById[live.project_id]?.address || 'Untitled project') : 'Internal / other'
      byProject[key] = (byProject[key] || 0) + liveHours
    }
    const segments = Object.entries(byProject).map(([label, hours]) => ({ label, hours })).sort((a, b) => b.hours - a.hours)
    const total = segments.reduce((s, seg) => s + seg.hours, 0)
    return { segments, total }
  }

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
          <div style={{ padding: 28, display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 1100 }}>

            {/* THIS WEEK — a ring per person, segmented by which project the hours went to */}
            {people.length > 0 && (
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
                  <button onClick={() => setWeekOffset(o => o - 1)} style={{ background: 'transparent', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, width: 24, height: 24, color: 'rgba(200,194,187,0.5)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, lineHeight: 1 }}>‹</button>
                  <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>{weekLabel}</div>
                  <button onClick={() => setWeekOffset(o => o + 1)} style={{ background: 'transparent', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, width: 24, height: 24, color: 'rgba(200,194,187,0.5)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, lineHeight: 1 }}>›</button>
                  {weekOffset !== 0 && <button onClick={() => setWeekOffset(0)} style={{ background: 'transparent', border: 'none', color: 'rgba(100,150,220,0.8)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase' }}>Jump to this week</button>}
                </div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '22px 18px', display: 'flex', justifyContent: 'flex-start', flexWrap: 'wrap' as const, gap: 32 }}>
                  {people.map(person => {
                    const { segments, total } = weeklyBreakdownFor(person)
                    const live = weekOffset === 0 ? liveFor(person) : undefined
                    const size = 108, stroke = 11
                    const r = size / 2 - stroke
                    const c = 2 * Math.PI * r
                    let cumulative = 0
                    return (
                      <div key={person} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, width: 180 }}>
                        <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
                          <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
                            <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(200,194,187,0.08)" strokeWidth={stroke} />
                            {total > 0 && segments.map((seg, i) => {
                              const share = seg.hours / total
                              const dash = share * c
                              const offset = c - cumulative * c
                              cumulative += share
                              const color = seg.label === 'Internal / other' ? INTERNAL_RING_COLOR : RING_SEGMENT_COLORS[i % RING_SEGMENT_COLORS.length]
                              return <circle key={seg.label} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeDasharray={`${dash} ${c - dash}`} strokeDashoffset={offset} style={{ transition: 'stroke-dashoffset 0.3s' }} />
                            })}
                          </svg>
                          <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                            <div style={{ fontSize: 17, fontWeight: 600, color: '#fff' }}>{total.toFixed(1)}h</div>
                            <div style={{ fontSize: 8.5, color: 'rgba(200,194,187,0.35)', marginTop: 1 }}>{weekOffset === 0 ? 'this week' : 'that week'}</div>
                          </div>
                          {live && <span style={{ position: 'absolute', top: -2, right: -2, width: 9, height: 9, borderRadius: '50%', background: 'rgba(210,90,90,0.9)', boxShadow: '0 0 6px rgba(210,90,90,0.8)', border: '2px solid #1A1F28' }} />}
                        </div>
                        <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.55)', textAlign: 'center' as const }}>{person}{live && <span style={{ color: 'rgba(210,90,90,0.85)', display: 'block', fontSize: 9 }}>tracking now</span>}</div>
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
              </div>
            )}

            {/* AVERAGES — shoot and edit time kept separate, property vs. everything else, plus the blended rate charged */}
            <div>
              <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Average shoot & edit time</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 14, marginBottom: 14 }}>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{propertyShootAvg !== null ? `${propertyShootAvg.toFixed(1)}h` : '—'}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Shoot · property{shootSplit.property.length > 0 ? ` · ${shootSplit.property.length} job${shootSplit.property.length !== 1 ? 's' : ''}` : ''}</div>
                </div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{otherShootAvg !== null ? `${otherShootAvg.toFixed(1)}h` : '—'}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Shoot · other{shootSplit.other.length > 0 ? ` · ${shootSplit.other.length} job${shootSplit.other.length !== 1 ? 's' : ''}` : ''}</div>
                </div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{propertyEditAvg !== null ? `${propertyEditAvg.toFixed(1)}h` : '—'}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Edit · property{editSplit.property.length > 0 ? ` · ${editSplit.property.length} job${editSplit.property.length !== 1 ? 's' : ''}` : ''}</div>
                </div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{otherEditAvg !== null ? `${otherEditAvg.toFixed(1)}h` : '—'}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Edit · other{editSplit.other.length > 0 ? ` · ${editSplit.other.length} job${editSplit.other.length !== 1 ? 's' : ''}` : ''}</div>
                </div>
              </div>
              <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{avgHourlyRate !== null ? `$${avgHourlyRate.toFixed(0)}/hr` : '—'}</div>
                <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Average rate charged, Pre-Production + Shoot + Edit{projectsForRate > 0 ? ` · across ${projectsForRate} job${projectsForRate !== 1 ? 's' : ''}` : ''}</div>
              </div>
            </div>

            {/* TURNAROUND — shoot date to first delivery */}
            {turnaroundRows.length > 0 && (
              <div>
                <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Turnaround — shoot to delivery</div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 16 }}>
                  <div>
                    <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{avgTurnaroundDays !== null ? `${avgTurnaroundDays.toFixed(1)} days` : '—'}</div>
                    <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Average, across {turnaroundRows.length} delivered job{turnaroundRows.length !== 1 ? 's' : ''}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, height: 120 }}>
                    {recentTurnaround.map(r => {
                      const barPct = Math.max(2, (r.days / maxTurnaroundDays) * 100)
                      const label = new Date(r.deliveredAt).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })
                      return (
                        <div key={r.id} title={r.title} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: 6, height: '100%' }}>
                          <span style={{ fontSize: 9, color: 'rgba(200,194,187,0.5)' }}>{r.days}d</span>
                          <div style={{ width: '100%', maxWidth: 26, height: `${barPct}%`, minHeight: 2, background: 'rgba(210,175,80,0.75)', borderRadius: '3px 3px 0 0' }} />
                          <span style={{ fontSize: 9, color: 'rgba(200,194,187,0.35)', whiteSpace: 'nowrap' as const }}>{label}</span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* BY CLIENT — lifetime hours against lifetime spend */}
            {clientRows.length > 0 && (
              <div>
                <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>By client — hours vs. spend</div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '9px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.3)' }}>
                    <span style={{ flex: 1, minWidth: 0 }}>Client</span>
                    <span style={{ width: 60, flexShrink: 0, textAlign: 'right' as const }}>Jobs</span>
                    <span style={{ width: 70, flexShrink: 0, textAlign: 'right' as const }}>Hours</span>
                    <span style={{ width: 90, flexShrink: 0, textAlign: 'right' as const }}>Spend</span>
                    <span style={{ width: 70, flexShrink: 0, textAlign: 'right' as const }}>$/hr</span>
                  </div>
                  {clientRows.map((r, i) => (
                    <div key={r.client} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '11px 18px', borderBottom: i < clientRows.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none' }}>
                      <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: '#C8C2BB', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>{r.client}</span>
                      <span style={{ width: 60, flexShrink: 0, fontSize: 11, color: 'rgba(200,194,187,0.4)', textAlign: 'right' as const }}>{r.projectCount}</span>
                      <span style={{ width: 70, flexShrink: 0, fontSize: 12, fontWeight: 500, color: '#C8C2BB', textAlign: 'right' as const }}>{r.hours.toFixed(1)}h</span>
                      <span style={{ width: 90, flexShrink: 0, fontSize: 11, color: 'rgba(200,194,187,0.4)', textAlign: 'right' as const }}>{r.spend > 0 ? `$${r.spend.toLocaleString()}` : '—'}</span>
                      <span style={{ width: 70, flexShrink: 0, fontSize: 11, color: 'rgba(200,194,187,0.4)', textAlign: 'right' as const }}>{r.rate !== null ? `$${r.rate.toFixed(0)}` : '—'}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ALL PROJECTS — one line each, click through to that project's history */}
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
                <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>All projects — {projectRows.length}</div>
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
                    {p.archived && <span style={{ flexShrink: 0, fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '2px 7px', borderRadius: 2, background: 'rgba(200,194,187,0.06)', color: 'rgba(200,194,187,0.35)' }}>Archived</span>}
                    <span style={{ width: 90, flexShrink: 0, fontSize: 11, color: 'rgba(200,194,187,0.35)', textAlign: 'right' as const }}>{p.shoot_date ? new Date(p.shoot_date + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : 'No shoot date'}</span>
                    <span style={{ width: 60, flexShrink: 0, fontSize: 12, fontWeight: 500, color: '#C8C2BB', textAlign: 'right' as const }}>{(perProjectTotal[p.id] || 0).toFixed(1)}h</span>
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
