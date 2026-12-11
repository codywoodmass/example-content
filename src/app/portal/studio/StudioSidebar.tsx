'use client'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'

const NAV = [
  { label: 'Overview', items: [
    { id: 'dashboard', label: 'Example Content', href: '', view: 'dashboard' },
  ]},
  { label: 'Work', items: [
    { id: 'projects', label: 'Projects', href: '/portal/studio/projects', view: '' },
    { id: 'schedule', label: 'Schedule', href: '', view: 'schedule' },
    { id: 'bookings', label: 'Booking Requests', href: '', view: 'bookings' },
    { id: 'brief', label: 'Property Brief', href: '/portal/studio/brief', view: '' },
    { id: 'todos', label: 'To Do List', href: '/portal/studio/todos', view: '' },
  ]},
  { label: 'Team', items: [
    { id: 'team', label: 'Team', href: '/portal/studio/team', view: '' },
    { id: 'time-tracking', label: 'Time Tracking', href: '/portal/studio/team/time-tracking', view: '' },
    { id: 'equipment', label: 'Equipment', href: '/portal/studio/equipment', view: '' },
    { id: 'archive', label: 'Archive', href: '/portal/studio/archive', view: '' },
  ]},
  { label: 'Finance', items: [
    { id: 'finance', label: 'P&L Overview', href: '', view: 'finance' },
    { id: 'invoices', label: 'Invoices', href: '/portal/studio/invoices', view: '' },
  ]},
  { label: 'Clients', items: [
    { id: 'clients', label: 'Clients', href: '/portal/studio/clients' },
    { id: 'agencies', label: 'Agencies', href: '/portal/studio/agencies' },
    { id: 'pitches', label: 'Brief Creator', href: '/portal/studio/pitches' },
    { id: 'quotes', label: 'Quote Generator', href: '/portal/studio/quotes' },
  ]},
]

export default function StudioSidebar({ active, onViewChange }: { active?: string; onViewChange?: (view: string) => void }) {
  const router = useRouter()
  const [name, setName] = useState('')
  const [role, setRole] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [photoUrl, setPhotoUrl] = useState<string | null>(null)
  const [photoBroken, setPhotoBroken] = useState(false)
  // Scoped to whoever is actually logged in — Cody only ever sees
  // notifications addressed to his own email, Fin only his, each mounting
  // of this sidebar (every studio page) re-fetches fresh.
  const [myEmail, setMyEmail] = useState<string | null>(null)
  const [notifs, setNotifs] = useState<{ id: string; title: string; message: string; project_id: string | null; created_at: string }[]>([])
  const [notifOpen, setNotifOpen] = useState(false)

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) return
      const { data: profile } = await supabase.from('profiles').select('role, full_name').eq('id', session.user.id).maybeSingle()
      setRole(profile?.role || null)
      setName(profile?.full_name || session.user.email || 'Studio')
      setMyEmail(session.user.email || null)
      // Reuses whatever photo is set on the person's Team & Time profile —
      // matched by email, same resolution used for live time-tracking
      // attribution, so this stays consistent with that rather than
      // needing its own separate avatar field.
      if (session.user.email) {
        const { data: member } = await supabase.from('team1').select('photo_url').ilike('email', session.user.email).maybeSingle()
        if (member?.photo_url) setPhotoUrl(member.photo_url)
        const { data: n } = await supabase.from('notifications').select('id,title,message,project_id,created_at').ilike('user_email', session.user.email).eq('read', false).order('created_at', { ascending: false })
        if (n) setNotifs(n)
      }
    })
  }, [])

  async function openNotif(n: { id: string; project_id: string | null }) {
    await supabase.from('notifications').update({ read: true }).eq('id', n.id)
    setNotifs(p => p.filter(x => x.id !== n.id))
    setNotifOpen(false)
    if (n.project_id) router.push('/portal/studio/projects?open=' + n.project_id)
    else router.push('/portal/studio#bookings')
  }

  async function markAllNotifsRead() {
    if (!myEmail) return
    await supabase.from('notifications').update({ read: true }).ilike('user_email', myEmail).eq('read', false)
    setNotifs([])
    setNotifOpen(false)
  }

  // Editors get everything except Finance, Team / Time Tracking / Equipment,
  // and booking requests. Fail closed while role is still loading (null) so none of this
  // flashes for an editor account — it only appears once the role is confirmed
  // as exactly 'studio'.
  const nav = NAV
    .filter(group => role === 'studio' || (group.label !== 'Finance' && group.label !== 'Team'))
    .map(group => group.label === 'Work' && role !== 'studio'
      ? { ...group, items: group.items.filter(item => item.id !== 'bookings') }
      : group)
  const initial = (name || 'S').trim().charAt(0).toUpperCase()

  async function handleSignOut() {
    await supabase.auth.signOut()
    router.push('/login')
  }

  return (
    <>
      <style>{`
        .ec-studio-topbar { display: none; }
        .ec-studio-backdrop { display: none; }
        .ec-studio-sidebar-close { display: none; }
        .ec-studio-sidebar { width: 210px; flex-shrink: 0; position: sticky; top: 0; height: 100vh; transform: none; }
        @media (max-width: 860px) {
          .ec-studio-topbar { display: flex !important; }
          .ec-studio-backdrop.open { display: block !important; }
          .ec-studio-sidebar { position: fixed !important; top: 0; left: 0; height: 100vh; z-index: 60; transform: translateX(-100%); transition: transform 0.25s ease; }
          .ec-studio-sidebar.open { transform: translateX(0); }
          .ec-studio-sidebar-close { display: flex !important; }
          .ec-studio-main { padding-top: 56px; }
          .ec-split-pane { flex-direction: column !important; height: auto !important; overflow: visible !important; }
          .ec-split-list { width: 100% !important; height: auto !important; max-height: 280px; border-right: none !important; border-bottom: 0.5px solid rgba(200,194,187,0.09); }
        }
        @media (max-width: 640px) {
          .ec-form-grid-2 { grid-template-columns: 1fr !important; }
          .ec-form-grid-3 { grid-template-columns: 1fr !important; }
          .ec-form-grid-4 { grid-template-columns: 1fr !important; }
          .ec-form-grid-5 { grid-template-columns: repeat(2,1fr) !important; }
          .ec-shoot-date-row { grid-template-columns: 1fr 1fr !important; }
        }
        @media (max-width: 900px) {
          .ec-dash-split { grid-template-columns: 1fr !important; }
          .ec-form-grid-4 { grid-template-columns: repeat(2,1fr) !important; }
        }
        @media (max-width: 860px) {
          .ec-video-row { flex-direction: column !important; width: 94vw !important; height: auto !important; max-height: 92vh; overflow-y: auto; }
          .ec-video-row > div:first-child { width: 100% !important; height: 50vh !important; }
          .ec-video-row > div:first-child iframe { max-width: 100% !important; width: 100% !important; height: 100% !important; }
          .ec-video-row .ec-feedback-panel { width: 100% !important; height: 220px !important; flex-shrink: 0 !important; }
        }
        @media (max-width: 900px) {
          .ec-kanban { display: flex !important; overflow-x: auto !important; }
          .ec-kanban > div { min-width: 260px !important; flex-shrink: 0 !important; }
          .ec-deck-editor { display: flex !important; overflow-x: auto !important; }
          .ec-deck-editor > div { flex-shrink: 0 !important; }
          .ec-deck-editor > div:first-child { width: 210px !important; }
          .ec-deck-editor > div:nth-child(2) { width: 86vw !important; }
          .ec-deck-editor > div:last-child { width: 280px !important; }
        }
        @media (max-width: 860px) {
          .ec-toolbar-wrap { height: auto !important; flex-wrap: wrap !important; padding: 12px 16px !important; gap: 10px; row-gap: 10px; position: static !important; }
          .ec-toolbar-wrap > div:last-child { flex-wrap: wrap !important; width: 100%; }
        }
      `}</style>

      {/* MOBILE TOPBAR */}
      <div className="ec-studio-topbar" style={{ position: 'fixed', top: 0, left: 0, right: 0, height: 56, zIndex: 40, background: 'rgba(14,16,20,0.92)', backdropFilter: 'blur(10px)', borderBottom: '0.5px solid rgba(200,194,187,0.09)', alignItems: 'center', justifyContent: 'space-between', padding: '0 16px' }}>
        <img src="/images/Pale_logo_EX.png" alt="Example Content" style={{ height: 28, objectFit: 'contain' }} />
        <button onClick={() => setMenuOpen(true)} aria-label="Menu" style={{ background: 'transparent', border: 'none', width: 28, height: 20, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', cursor: 'pointer', padding: 0 }}>
          <span style={{ height: 1.5, background: '#C8C2BB', width: '100%' }} />
          <span style={{ height: 1.5, background: '#C8C2BB', width: '100%' }} />
          <span style={{ height: 1.5, background: '#C8C2BB', width: '100%' }} />
        </button>
      </div>

      {/* BACKDROP */}
      <div className={`ec-studio-backdrop ${menuOpen ? 'open' : ''}`} onClick={() => setMenuOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 55 }} />

      <aside className={`ec-studio-sidebar ${menuOpen ? 'open' : ''}`} style={{ background: '#14181F', borderRight: '0.5px solid rgba(200,194,187,0.09)', display: 'flex', flexDirection: 'column', fontFamily: 'Geist, sans-serif' }}>
        <div style={{ padding: '16px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <img src="/images/Pale_logo_EX.png" alt="Example Content" style={{ height: 44, objectFit: 'contain', maxWidth: 174 }} />
          <button onClick={() => setMenuOpen(false)} aria-label="Close menu" className="ec-studio-sidebar-close" style={{ background: 'transparent', border: 'none', color: 'rgba(200,194,187,0.5)', fontSize: 20, cursor: 'pointer', lineHeight: 1 }}>×</button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', position: 'relative' }}>
          {photoUrl && !photoBroken ? (
            <img src={photoUrl} alt={name} onError={() => setPhotoBroken(true)} style={{ width: 30, height: 30, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
          ) : (
            <div style={{ width: 30, height: 30, borderRadius: '50%', background: 'rgba(200,194,187,0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, fontSize: 12, fontWeight: 600, color: '#C8C2BB' }}>{initial}</div>
          )}
          <div style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
          <button onClick={() => setNotifOpen(p => !p)} aria-label="Notifications" style={{ position: 'relative', background: 'transparent', border: 'none', cursor: 'pointer', padding: 4, flexShrink: 0, color: 'rgba(200,194,187,0.6)' }}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></svg>
            {notifs.length > 0 && <span style={{ position: 'absolute', top: -2, right: -2, minWidth: 14, height: 14, padding: '0 3px', borderRadius: 7, background: 'rgba(210,90,90,0.9)', color: '#fff', fontSize: 9, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 }}>{notifs.length}</span>}
          </button>
          {notifOpen && (
            <>
              <div onClick={() => setNotifOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 300, background: 'rgba(0,0,0,0.5)' }} />
              <div style={{ position: 'absolute', top: '100%', left: 0, marginTop: 6, width: 300, maxHeight: 360, overflowY: 'auto', background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 8, boxShadow: '0 16px 40px rgba(0,0,0,0.5)', zIndex: 301 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: '#fff' }}>Notifications</span>
                  {notifs.length > 0 && <button onClick={markAllNotifsRead} style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>Mark all read</button>}
                </div>
                {notifs.length === 0 ? (
                  <div style={{ padding: '24px 14px', textAlign: 'center', fontSize: 11, color: 'rgba(200,194,187,0.3)' }}>You're all caught up</div>
                ) : notifs.map(n => (
                  <div key={n.id} onClick={() => openNotif(n)} style={{ padding: '10px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', cursor: 'pointer' }}>
                    <div style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB', marginBottom: 3 }}>{n.title}</div>
                    <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.45)', lineHeight: 1.5 }}>{n.message}</div>
                    <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.25)', marginTop: 4 }}>{new Date(n.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}</div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
        <nav style={{ padding: '12px 10px', flex: 1, overflowY: 'auto' }}>
          {nav.map(group => (
            <div key={group.label}>
              <div style={{ fontSize: 10, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.22)', padding: '0 8px', margin: '14px 0 5px' }}>{group.label}</div>
              {group.items.map(item => (
                <button key={item.id} onClick={() => {
                  setMenuOpen(false)
                  if (onViewChange && (item as any).view) {
                    onViewChange((item as any).view)
                  } else if ((item as any).view) {
                    router.push('/portal/studio#' + (item as any).view)
                  } else if (item.href) {
                    router.push(item.href)
                  }
                }} style={{ display: 'flex', alignItems: 'center', width: '100%', padding: '8px 10px', borderRadius: 5, fontSize: 12, color: active === item.id ? '#fff' : 'rgba(255,255,255,0.65)', background: active === item.id ? 'rgba(61,71,86,0.4)' : 'transparent', border: active === item.id ? '0.5px solid rgba(200,194,187,0.09)' : '0.5px solid transparent', cursor: 'pointer', marginBottom: 1, textAlign: 'left', fontFamily: 'inherit' }}>
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div style={{ padding: 12, borderTop: '0.5px solid rgba(200,194,187,0.09)' }}>
          <button onClick={handleSignOut} style={{ width: '100%', padding: '8px 10px', borderRadius: 5, fontSize: 12, color: 'rgba(200,194,187,0.3)', background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit' }}>Sign out</button>
        </div>
      </aside>
    </>
  )
}
