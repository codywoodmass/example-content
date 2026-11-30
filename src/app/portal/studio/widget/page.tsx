'use client'
import { useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useTimeTracking } from '@/lib/timeTracking'

// Minimal, always-on-top time tracker — the page the desktop widget's
// Electron shell points its floating window at. Deliberately tiny: a
// project picker, a phase, a start/stop button and a live counter. Lives
// on the real site so the widget never drifts from the studio portal's
// own project list or active_timers data; the Electron side only supplies
// the floating/frameless/drag/always-on-top window chrome around it.
const TIME_PHASES = ['Pre-Production', 'Shooting', 'Editing']

// Only stages where there's actually editing/revision work to clock time
// against — Enquiry/Pre-Production/Shooting/Completed etc. don't need a
// project in this picker.
const TRACKABLE_STAGES = ['Post-Production', 'Revisions', 'Awaiting Confirmation']

// Below this the panel has no room for labels/pickers — just the counter
// and a single play/pause button, so the widget stays usable even
// shrunk down to a tiny corner tile.
const COMPACT_WIDTH = 170
const COMPACT_HEIGHT = 130

type ProjectOption = { id: string; label: string }

// elapsedLabel (in lib/timeTracking.ts) rounds to the minute and only ticks
// every 30s via useTimeTracking's shared `now` — fine for the main portal's
// "tracking since…" lines, but gives no visible sign of life in a widget
// this small. This ticks every second and keeps seconds in the output so
// the counter is visibly moving.
function elapsedWithSeconds(startedAt: string, now: number): string {
  const totalSec = Math.max(0, Math.floor((now - new Date(startedAt).getTime()) / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

// Native <select> renders its open list in its own OS-level layer on
// macOS/Electron, which ignores the page's (and the window's) bounds
// entirely — in a small frameless window that means the list visibly
// spills outside the panel. This renders the open list as ordinary DOM
// content instead, so it's clipped by the window like everything else.
function Dropdown({ value, onChange, options, placeholder }: {
  value: string
  onChange: (v: string) => void
  options: { value: string; label: string }[]
  placeholder: string
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onDocDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [open])

  const selected = options.find(o => o.value === value)

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" onClick={() => setOpen(o => !o)} style={{
        width: '100%', textAlign: 'left', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6,
        background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4,
        padding: '7px 9px', fontSize: 12, color: selected ? '#C8C2BB' : 'rgba(200,194,187,0.4)', fontFamily: 'inherit', cursor: 'pointer',
      }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selected?.label || placeholder}</span>
        <span style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)', flexShrink: 0 }}>▾</span>
      </button>
      {open && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, zIndex: 20,
          maxHeight: 120, overflowY: 'auto', background: '#15181d', border: '0.5px solid rgba(200,194,187,0.2)', borderRadius: 4,
          boxShadow: '0 4px 14px rgba(0,0,0,0.4)',
        }}>
          {options.map(o => (
            <div key={o.value} onClick={() => { onChange(o.value); setOpen(false) }} style={{
              padding: '7px 9px', fontSize: 12, cursor: 'pointer', color: '#C8C2BB',
              background: o.value === value ? 'rgba(200,194,187,0.08)' : 'transparent',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{o.label}</div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function TimeTrackerWidget() {
  const tracker = useTimeTracking()
  const [checkingAuth, setCheckingAuth] = useState(true)
  const [authed, setAuthed] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loginError, setLoginError] = useState('')
  const [loginLoading, setLoginLoading] = useState(false)
  const [projects, setProjects] = useState<ProjectOption[]>([])
  const [selectedProject, setSelectedProject] = useState('')
  const [phase, setPhase] = useState('Editing')
  const [compact, setCompact] = useState(false)
  const [liveNow, setLiveNow] = useState(Date.now())
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const id = setInterval(() => setLiveNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect
      setCompact(width < COMPACT_WIDTH || height < COMPACT_HEIGHT)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) { setCheckingAuth(false); return }
      const { data: profile } = await supabase.from('profiles').select('role').eq('id', session.user.id).maybeSingle()
      if (profile?.role === 'studio' || profile?.role === 'editor') setAuthed(true)
      else await supabase.auth.signOut()
      setCheckingAuth(false)
    })
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') setAuthed(false)
    })
    return () => subscription.unsubscribe()
  }, [])

  useEffect(() => {
    if (!authed) return

    async function loadProjects() {
      const { data } = await supabase.from('projects1').select('id, client, address, title, archived, stage')
      const options = (data || [])
        .filter(p => !p.archived && TRACKABLE_STAGES.includes(p.stage))
        .map(p => {
          const client = p.client || 'Unknown client'
          // Same client can have more than one active job at once (seen live:
          // two "Anya Bliss" / two "Lifefitness" entries) — the client name
          // alone can't tell those apart, so always pair it with the job's
          // own title/address. `title` first, matching every other project
          // list in the portal (Projects page rows, etc.) — it's the field
          // studio staff actually keep current; `address` is the literal
          // street address and can go stale (seen live: a project's address
          // still said an old suburb after the job itself had moved).
          const job = p.title || p.address
          return { id: p.id, label: job ? `${client} — ${job}` : client }
        })
        .sort((a, b) => a.label.localeCompare(b.label))
      setProjects(options)
    }

    loadProjects()
    // The widget is typically left running and just shown/hidden all day
    // rather than relaunched, so a newly-moved-to-Post-Production project
    // needs a way to show up without a manual Reload: a periodic refresh,
    // plus an immediate one whenever the window is brought back into focus.
    const interval = setInterval(loadProjects, 60000)
    window.addEventListener('focus', loadProjects)
    return () => { clearInterval(interval); window.removeEventListener('focus', loadProjects) }
  }, [authed])

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    setLoginLoading(true)
    setLoginError('')
    const { data, error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) { setLoginError(error.message); setLoginLoading(false); return }
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', data.user.id).maybeSingle()
    if (profile?.role === 'studio' || profile?.role === 'editor') {
      setAuthed(true)
    } else {
      await supabase.auth.signOut()
      setLoginError('Studio accounts only.')
    }
    setLoginLoading(false)
  }

  function closeWidget() {
    ;(window as any).ecWidget?.hide?.()
  }

  const dragStyle: React.CSSProperties = { WebkitAppRegion: 'drag' } as React.CSSProperties
  const noDragStyle: React.CSSProperties = { WebkitAppRegion: 'no-drag' } as React.CSSProperties

  const trackingThis = tracker.mine
  const currentProjectLabel = trackingThis ? projects.find(p => p.id === trackingThis.project_id)?.label || 'Untitled project' : ''

  // Tells the Electron shell to swap its menu-bar icon red/idle — the main
  // process has no view into Supabase state on its own, so the page (which
  // already polls active_timers via useTimeTracking) reports it over the
  // bridge preload.js exposes.
  useEffect(() => {
    ;(window as any).ecWidget?.setTracking?.(!!trackingThis)
  }, [trackingThis])

  // Keeps the picker pointed at whatever's actively being tracked, so
  // hitting pause in the compact view and then play again resumes the same
  // project — compact mode has no dropdown to re-pick it from.
  useEffect(() => {
    if (trackingThis) setSelectedProject(trackingThis.project_id)
  }, [trackingThis?.project_id])

  if (compact && authed && !checkingAuth) {
    return (
      <div ref={rootRef} style={{
        width: '100vw', height: '100vh', boxSizing: 'border-box', overflow: 'hidden',
        background: trackingThis ? 'rgba(45,16,16,0.88)' : 'rgba(14,16,20,0.86)',
        border: `0.5px solid ${trackingThis ? 'rgba(210,90,90,0.4)' : 'rgba(200,194,187,0.18)'}`, borderRadius: 10,
        fontFamily: 'Geist, sans-serif', color: '#C8C2BB', display: 'flex', flexDirection: 'column',
      }}>
        <div style={{ ...dragStyle, height: 14, cursor: 'grab', display: 'flex', justifyContent: 'flex-end' }}>
          <button onClick={closeWidget} style={{ ...noDragStyle, background: 'transparent', border: 'none', color: 'rgba(200,194,187,0.4)', fontSize: 11, cursor: 'pointer', padding: '0 5px', lineHeight: 1 }}>✕</button>
        </div>
        <div style={{ ...noDragStyle, flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          <div style={{ fontSize: 18, fontWeight: 600, color: trackingThis ? 'rgba(210,90,90,0.95)' : 'rgba(200,194,187,0.5)', fontVariantNumeric: 'tabular-nums' }}>
            {trackingThis ? elapsedWithSeconds(trackingThis.started_at, liveNow) : '—'}
          </div>
          <button
            disabled={tracker.busy || (!trackingThis && !selectedProject)}
            onClick={() => trackingThis ? tracker.stop() : tracker.start(selectedProject, phase)}
            title={!trackingThis && !selectedProject ? 'Expand the widget to pick a project first' : ''}
            style={{
              width: 30, height: 30, borderRadius: '50%', border: 'none', fontSize: 13, lineHeight: 1,
              background: trackingThis ? '#C8C2BB' : 'rgba(210,90,90,0.12)',
              color: trackingThis ? '#111' : 'rgba(210,90,90,0.9)',
              cursor: tracker.busy || (!trackingThis && !selectedProject) ? 'not-allowed' : 'pointer',
              opacity: !trackingThis && !selectedProject ? 0.4 : 1,
            }}
          >{trackingThis ? '⏸' : '▶'}</button>
        </div>
      </div>
    )
  }

  return (
    <div ref={rootRef} style={{
      width: '100vw', height: '100vh', boxSizing: 'border-box', overflow: 'hidden',
      background: 'rgba(14,16,20,0.86)', border: '0.5px solid rgba(200,194,187,0.18)', borderRadius: 10,
      fontFamily: 'Geist, sans-serif', color: '#C8C2BB', display: 'flex', flexDirection: 'column',
    }}>
      <div style={{ ...dragStyle, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '9px 10px 7px', cursor: 'grab' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: trackingThis ? 'rgba(210,90,90,0.9)' : 'rgba(200,194,187,0.3)', boxShadow: trackingThis ? '0 0 6px rgba(210,90,90,0.8)' : 'none' }} />
          <span style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.5)' }}>Time tracker</span>
        </div>
        <button onClick={closeWidget} style={{ ...noDragStyle, background: 'transparent', border: 'none', color: 'rgba(200,194,187,0.4)', fontSize: 13, cursor: 'pointer', padding: '2px 4px', lineHeight: 1 }}>✕</button>
      </div>

      <div style={{ flex: 1, padding: '2px 14px 14px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 10, overflow: 'hidden' }}>
        {checkingAuth ? (
          <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.4)', textAlign: 'center' }}>Loading…</div>
        ) : !authed ? (
          <form onSubmit={handleLogin} style={{ ...noDragStyle, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input type="email" placeholder="Email" value={email} onChange={e => setEmail(e.target.value)} required
              style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 9px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
            <input type="password" placeholder="Password" value={password} onChange={e => setPassword(e.target.value)} required
              style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 9px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
            {loginError && <div style={{ fontSize: 11, color: 'rgba(210,90,90,0.9)' }}>{loginError}</div>}
            <button type="submit" disabled={loginLoading} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px', borderRadius: 4, border: 'none', background: '#C8C2BB', color: '#111', cursor: loginLoading ? 'not-allowed' : 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>
              {loginLoading ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        ) : trackingThis ? (
          <div style={{ ...noDragStyle, display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center', textAlign: 'center' }}>
            <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.6)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>{currentProjectLabel}</div>
            <div style={{ fontSize: 26, fontWeight: 600, color: 'rgba(210,90,90,0.95)', fontVariantNumeric: 'tabular-nums' }}>
              {elapsedWithSeconds(trackingThis.started_at, liveNow)}
            </div>
            <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)', textTransform: 'uppercase', letterSpacing: '0.1em' }}>{trackingThis.phase}</div>
            <button disabled={tracker.busy} onClick={tracker.stop} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 20px', borderRadius: 4, border: 'none', background: '#C8C2BB', color: '#111', cursor: tracker.busy ? 'not-allowed' : 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>
              Stop tracking
            </button>
          </div>
        ) : (
          <div style={{ ...noDragStyle, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Dropdown value={selectedProject} onChange={setSelectedProject} placeholder="— Pick a project —"
              options={projects.map(p => ({ value: p.id, label: p.label }))} />
            <Dropdown value={phase} onChange={setPhase} placeholder="Phase"
              options={TIME_PHASES.map(p => ({ value: p, label: p }))} />
            <button disabled={!selectedProject || tracker.busy} onClick={() => tracker.start(selectedProject, phase)}
              style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px', borderRadius: 4, border: '0.5px solid rgba(210,90,90,0.35)', color: 'rgba(210,90,90,0.9)', background: 'rgba(210,90,90,0.08)', cursor: !selectedProject || tracker.busy ? 'not-allowed' : 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>
              ▶ Start tracking
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
