'use client'
import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useTimeTracking, elapsedLabel } from '@/lib/timeTracking'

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

type ProjectOption = { id: string; label: string }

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
    supabase.from('projects1').select('id, client, address, title, archived, stage').then(({ data }) => {
      const options = (data || [])
        .filter(p => !p.archived && TRACKABLE_STAGES.includes(p.stage))
        .map(p => {
          const client = p.client || 'Unknown client'
          // Same client can have more than one active job at once (seen live:
          // two "Anya Bliss" / two "Lifefitness" entries) — the client name
          // alone can't tell those apart, so always pair it with the job's
          // own address/title.
          const job = p.address || p.title
          return { id: p.id, label: job ? `${client} — ${job}` : client }
        })
        .sort((a, b) => a.label.localeCompare(b.label))
      setProjects(options)
    })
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

  return (
    <div style={{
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

      <div style={{ flex: 1, padding: '2px 14px 14px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 10 }}>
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
            <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.6)' }}>{currentProjectLabel}</div>
            <div style={{ fontSize: 26, fontWeight: 600, color: 'rgba(210,90,90,0.95)', fontVariantNumeric: 'tabular-nums' }}>
              {elapsedLabel(trackingThis.started_at, tracker.now)}
            </div>
            <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)', textTransform: 'uppercase', letterSpacing: '0.1em' }}>{trackingThis.phase}</div>
            <button disabled={tracker.busy} onClick={tracker.stop} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 20px', borderRadius: 4, border: 'none', background: '#C8C2BB', color: '#111', cursor: tracker.busy ? 'not-allowed' : 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>
              Stop tracking
            </button>
          </div>
        ) : (
          <div style={{ ...noDragStyle, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <select value={selectedProject} onChange={e => setSelectedProject(e.target.value)}
              style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 9px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
              <option value="">— Pick a project —</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            <select value={phase} onChange={e => setPhase(e.target.value)}
              style={{ background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 9px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
              {TIME_PHASES.map(p => <option key={p} value={p}>{p}</option>)}
            </select>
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
