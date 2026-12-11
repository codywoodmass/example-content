'use client'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import StudioSidebar from '../../StudioSidebar'
import { notify, ToastHost, ConfirmHost } from '@/lib/notify'
import { localDateKey } from '@/lib/time'
import { useTimeTracking, mondayOf } from '@/lib/timeTracking'

type ProjectLite = { id: string; title: string; client: string; address: string; category: string; shoot_date: string | null; archived: boolean; stage: string; amount: number | null }
type EntryLite = { project_id: string | null; phase: string; hours: number; entry_date: string }

const WEEK_REF_HOURS = 40
const BILLABLE_KPI_HOURS = 32
const PROJECT_PAGE_SIZE = 40
const PROJECT_DEFAULT_SHOWN = 15
const PHASES = ['Pre-Production', 'Shooting', 'Editing', 'Internal']
const PHASE_COLORS: Record<string, string> = {
  'Pre-Production': 'rgba(100,150,220,0.85)', 'Shooting': 'rgba(210,175,80,0.85)',
  'Editing': 'rgba(160,100,220,0.85)', 'Internal': 'rgba(200,194,187,0.4)',
}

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
  const [weeklyTotals, setWeeklyTotals] = useState<{ person: string; hours: number; billableHours: number }[]>([])
  const [projectSearch, setProjectSearch] = useState('')
  const [projectsExpanded, setProjectsExpanded] = useState(false)
  const [projectsPage, setProjectsPage] = useState(0)

  useEffect(() => { if (authorized) loadAll() }, [authorized])
  useEffect(() => { setProjectsExpanded(false); setProjectsPage(0) }, [projectSearch])

  async function loadAll() {
    setLoading(true)
    const [projRes, entryRes] = await Promise.all([
      // Deliberately no `.eq('archived', ...)` filter — this page's whole
      // point is a complete history, archived projects included.
      supabase.from('projects1').select('id, title, client, address, category, shoot_date, archived, stage, amount'),
      supabase.from('time_entries').select('project_id, phase, hours, entry_date'),
    ])
    if (projRes.error) notify('Could not load projects: ' + projRes.error.message, 'error')
    if (entryRes.error) notify('Could not load time entries: ' + entryRes.error.message, 'error')
    setProjects(projRes.data || [])
    setEntries(entryRes.data || [])
    await loadWeeklyTotals()
    setLoading(false)
  }

  async function loadWeeklyTotals() {
    const mondayStr = localDateKey(mondayOf(new Date()))
    const { data } = await supabase.from('time_entries').select('person, hours, billable').gte('entry_date', mondayStr)
    const byPerson: Record<string, { hours: number; billableHours: number }> = {}
    ;(data || []).forEach((row: any) => {
      const p = row.person || 'Unassigned'
      if (!byPerson[p]) byPerson[p] = { hours: 0, billableHours: 0 }
      const h = Number(row.hours) || 0
      byPerson[p].hours += h
      // Rows logged before the `billable` column existed come back null —
      // project-tied work is billable by default, so null counts as billable.
      if (row.billable !== false) byPerson[p].billableHours += h
    })
    setWeeklyTotals(Object.entries(byPerson).map(([person, v]) => ({ person, hours: v.hours, billableHours: v.billableHours })))
  }

  if (!authorized) return <main style={{ background: '#0E1014', minHeight: '100vh' }} />

  const projectById = Object.fromEntries(projects.map(p => [p.id, p]))

  // Per-project Shooting + Editing hours, split Property vs. every other
  // category — the two numbers asked for: "how long does a typical job
  // actually take to shoot and edit", by job type.
  const perProjectShootEdit: Record<string, number> = {}
  entries.forEach(e => {
    if (!e.project_id || (e.phase !== 'Shooting' && e.phase !== 'Editing')) return
    perProjectShootEdit[e.project_id] = (perProjectShootEdit[e.project_id] || 0) + (Number(e.hours) || 0)
  })
  const propertyTotals: number[] = []
  const otherTotals: number[] = []
  Object.entries(perProjectShootEdit).forEach(([pid, hours]) => {
    const proj = projectById[pid]
    if (!proj) return
    ;(proj.category === 'Property' ? propertyTotals : otherTotals).push(hours)
  })
  const avg = (arr: number[]) => arr.length ? arr.reduce((s, n) => s + n, 0) / arr.length : null
  const propertyAvg = avg(propertyTotals)
  const otherAvg = avg(otherTotals)

  // Average hourly rate actually charged: total amount invoiced on projects
  // that have logged Pre-Production/Shooting/Editing time, divided by that
  // time — a blended rate rather than an average of individual job rates.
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
    if (!proj || !proj.amount || hours <= 0) return
    revenueForRate += Number(proj.amount)
    hoursForRate += hours
    projectsForRate++
  })
  const avgHourlyRate = hoursForRate > 0 ? revenueForRate / hoursForRate : null

  // All-time totals by phase, and this month's total, for a general sense of
  // where the hours actually go over time.
  const byPhase: Record<string, number> = {}
  entries.forEach(e => { byPhase[e.phase] = (byPhase[e.phase] || 0) + (Number(e.hours) || 0) })
  const totalAllTime = Object.values(byPhase).reduce((s, n) => s + n, 0)
  const maxPhaseHours = Math.max(1, ...PHASES.map(ph => byPhase[ph] || 0))
  const monthStartStr = localDateKey(new Date(new Date().getFullYear(), new Date().getMonth(), 1))
  const totalThisMonth = entries.filter(e => e.entry_date >= monthStartStr).reduce((s, e) => s + (Number(e.hours) || 0), 0)

  // Month-on-month snapshot — last 12 calendar months that have any hours.
  const byMonth: Record<string, number> = {}
  entries.forEach(e => {
    const month = e.entry_date.slice(0, 7)
    byMonth[month] = (byMonth[month] || 0) + (Number(e.hours) || 0)
  })
  const recentMonths = Object.keys(byMonth).sort().slice(-12)
  const maxMonthHours = Math.max(1, ...recentMonths.map(m => byMonth[m]))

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

  const people = Array.from(new Set([...weeklyTotals.map(w => w.person), ...tracker.timers.map(t => t.person)]))
  const liveFor = (person: string) => tracker.timers.find(t => t.person === person)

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
            <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 1 }}>{totalAllTime.toFixed(0)}h logged all-time · {totalThisMonth.toFixed(1)}h this month</div>
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 28, color: 'rgba(200,194,187,0.3)', fontSize: 12 }}>Loading...</div>
        ) : (
          <div style={{ padding: 28, display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 1100 }}>

            {/* THIS WEEK — hours against a 40hr week, with a 32hr billable KPI marker */}
            {people.length > 0 && (
              <div>
                <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>This week</div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '20px 18px', display: 'flex', flexDirection: 'column', gap: 20 }}>
                  {people.map(person => {
                    const w = weeklyTotals.find(x => x.person === person)
                    const stored = w?.hours || 0
                    const storedBillable = w?.billableHours || 0
                    const live = liveFor(person)
                    const liveHours = live ? (tracker.now - new Date(live.started_at).getTime()) / 3600000 : 0
                    const total = stored + liveHours
                    const billable = storedBillable + liveHours
                    const totalPct = Math.min(100, (total / WEEK_REF_HOURS) * 100)
                    const billablePct = Math.min(100, (billable / WEEK_REF_HOURS) * 100)
                    const kpiPct = (BILLABLE_KPI_HOURS / WEEK_REF_HOURS) * 100
                    const kpiMet = billable >= BILLABLE_KPI_HOURS
                    return (
                      <div key={person} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
                          <span style={{ fontSize: 12, color: '#C8C2BB' }}>{person}{live && <span style={{ color: 'rgba(210,90,90,0.85)', marginLeft: 8, fontSize: 10 }}>tracking now</span>}</span>
                          <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.45)' }}>{billable.toFixed(1)}h billable · {total.toFixed(1)}h total</span>
                        </div>
                        <div style={{ position: 'relative', height: 10, background: 'rgba(200,194,187,0.06)', borderRadius: 5 }}>
                          <div style={{ position: 'absolute', inset: 0, width: `${totalPct}%`, background: 'rgba(200,194,187,0.14)', borderRadius: 5 }} />
                          <div style={{ position: 'absolute', inset: 0, width: `${billablePct}%`, background: kpiMet ? 'rgba(100,200,130,0.85)' : 'rgba(100,150,220,0.85)', borderRadius: 5, transition: 'width 0.3s' }} />
                          <div style={{ position: 'absolute', left: `${kpiPct}%`, top: -3, bottom: -3, width: 2, background: 'rgba(210,175,80,0.9)' }} />
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, color: 'rgba(200,194,187,0.3)' }}>
                          <span>0h</span>
                          <span style={{ position: 'relative', left: `${kpiPct - 50}%` }}>{BILLABLE_KPI_HOURS}h KPI</span>
                          <span>{WEEK_REF_HOURS}h</span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* AVERAGES — property vs. everything else, plus the blended rate charged */}
            <div>
              <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Average shoot + edit time & rate</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 14 }}>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{propertyAvg !== null ? `${propertyAvg.toFixed(1)}h` : '—'}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Per property project{propertyTotals.length > 0 ? ` · across ${propertyTotals.length} job${propertyTotals.length !== 1 ? 's' : ''}` : ''}</div>
                </div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{otherAvg !== null ? `${otherAvg.toFixed(1)}h` : '—'}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Per other project{otherTotals.length > 0 ? ` · across ${otherTotals.length} job${otherTotals.length !== 1 ? 's' : ''}` : ''}</div>
                </div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{avgHourlyRate !== null ? `$${avgHourlyRate.toFixed(0)}/hr` : '—'}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>Charged, Pre-Production + Shoot + Edit{projectsForRate > 0 ? ` · across ${projectsForRate} job${projectsForRate !== 1 ? 's' : ''}` : ''}</div>
                </div>
              </div>
            </div>

            {/* BY PHASE — all-time breakdown */}
            <div>
              <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>All-time, by phase</div>
              <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                {PHASES.map(phase => {
                  const hours = byPhase[phase] || 0
                  return (
                    <div key={phase} style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                      <span style={{ width: 100, flexShrink: 0, fontSize: 11, color: 'rgba(200,194,187,0.5)' }}>{phase}</span>
                      <div style={{ flex: 1, height: 7, background: 'rgba(200,194,187,0.06)', borderRadius: 4, overflow: 'hidden' }}>
                        <div style={{ height: '100%', width: `${(hours / maxPhaseHours) * 100}%`, background: PHASE_COLORS[phase], borderRadius: 4, transition: 'width 0.3s' }} />
                      </div>
                      <span style={{ width: 56, flexShrink: 0, fontSize: 12, fontWeight: 500, color: '#C8C2BB', textAlign: 'right' as const }}>{hours.toFixed(1)}h</span>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* MONTH ON MONTH — last 12 months with any hours logged */}
            {recentMonths.length > 1 && (
              <div>
                <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Month on month</div>
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '20px 20px 14px', display: 'flex', alignItems: 'flex-end', gap: 10, height: 160 }}>
                  {recentMonths.map(m => {
                    const hours = byMonth[m]
                    const barPct = Math.max(2, (hours / maxMonthHours) * 100)
                    const label = new Date(m + '-02T12:00:00').toLocaleDateString('en-NZ', { month: 'short', year: '2-digit' })
                    return (
                      <div key={m} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: 6, height: '100%' }}>
                        <span style={{ fontSize: 9, color: 'rgba(200,194,187,0.5)' }}>{hours.toFixed(0)}h</span>
                        <div style={{ width: '100%', maxWidth: 26, height: `${barPct}%`, minHeight: 2, background: 'rgba(100,150,220,0.75)', borderRadius: '3px 3px 0 0' }} />
                        <span style={{ fontSize: 9, color: 'rgba(200,194,187,0.35)', whiteSpace: 'nowrap' as const }}>{label}</span>
                      </div>
                    )
                  })}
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
