'use client'
import StudioSidebar from '../StudioSidebar'
import { useState, useEffect, useRef, useCallback } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { supabase } from '@/lib/supabase'
import { xeroAuthedFetch } from '@/lib/xeroClient'
import { notify, confirmDialog, ToastHost, ConfirmHost } from '@/lib/notify'
import { formatTime12, localDateKey } from '@/lib/time'
import { stageLabel } from '@/lib/stages'
import { parseLabeledNotes } from '@/lib/parseNotes'
import LabeledNotes from '@/components/studio/LabeledNotes'
import { useTimeTracking, elapsedLabel, ensureShootTimeEntry } from '@/lib/timeTracking'
import TimeTrackerBar from '@/components/studio/TimeTrackerBar'
import { PACKAGE_ESTIMATES } from '@/lib/packageEstimates'
import { fuzzySearch } from '@/lib/fuzzySearch'
import { logProjectFieldChanges, logProjectEvent } from '@/lib/projectHistory'
import { HOURLY_RATES, TRAVEL_RATE_PER_KM, computeSuggestedCost } from '@/lib/rateCard'

function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '—'
  const d = new Date(dateStr + 'T12:00:00')
  const day = d.toLocaleDateString('en-NZ', { weekday: 'long' })
  const date = d.getDate()
  const suffix = date === 1 || date === 21 || date === 31 ? 'st' : date === 2 || date === 22 ? 'nd' : date === 3 || date === 23 ? 'rd' : 'th'
  const month = d.toLocaleDateString('en-NZ', { month: 'long' })
  const year = d.getFullYear()
  return `${day} ${date}${suffix} ${month} ${year}`
}

type ShootDate = { id: string; date: string; start_time: string; end_time: string; notes: string; calendar_event_id?: string }
type ReferenceItem = { id: string; url: string; note: string }

// Recognises a pasted link from the four platforms the studio actually uses
// for references and builds the iframe URL that plays it inline, without
// needing an API key for any of them. Facebook's video plugin resolves the
// original URL itself (no ID extraction needed); Instagram's public posts
// support a plain /embed suffix the same way.
// A pasted "Embed" code (copied from the platform's own share menu) is HTML,
// not a link — src= on an <iframe>, or data-instgrm-permalink= on
// Instagram's <blockquote>, before any URL pattern matching happens. Without
// this, pasting embed code instead of a plain link would use the whole raw
// HTML blob as "the link" rather than the real permalink inside it.
function extractUrlFromInput(input: string): string {
  const trimmed = input.trim()
  let url = trimmed
  const src = trimmed.match(/\bsrc=["']([^"']+)["']/)
  const permalink = trimmed.match(/data-instgrm-permalink=["']([^"']+)["']/)
  const href = trimmed.match(/\bhref=["']([^"']+)["']/)
  if (src) url = src[1].startsWith('//') ? 'https:' + src[1] : src[1]
  else if (permalink) url = permalink[1]
  else if (href) url = href[1]
  // Facebook's plugin src wraps the real video URL in its own href= query
  // param — unwrap it so what's stored/shown is the actual post link, not
  // the plugin wrapper, which getEmbedInfo will re-wrap fresh anyway.
  if (url.includes('/plugins/video.php')) {
    try {
      const inner = new URL(url, 'https://www.facebook.com').searchParams.get('href')
      if (inner) url = decodeURIComponent(inner)
    } catch {}
  }
  return url
}

function getEmbedInfo(input: string): { platform: string; embedUrl: string } | null {
  const url = extractUrlFromInput(input)
  const yt = url.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/)
  if (yt) return { platform: 'YouTube', embedUrl: `https://www.youtube.com/embed/${yt[1]}` }
  const vimeo = url.match(/vimeo\.com\/(?:.*\/)?(\d+)/)
  if (vimeo) return { platform: 'Vimeo', embedUrl: `https://player.vimeo.com/video/${vimeo[1]}` }
  const insta = url.match(/instagram\.com\/(p|reel|tv)\/([a-zA-Z0-9_-]+)/)
  // Instagram's official embed.js + <blockquote> approach (the "correct" way
  // per their own docs) turned out to silently render nothing at all in
  // practice — worse than this. The plain /embed iframe at least reliably
  // shows the real post (thumbnail, caption, play control); tapping play can
  // still hand off to Instagram's own app/web player instead of truly
  // playing inline, which is Instagram's own behaviour on taps like this
  // generally, independent of which embed technique is used.
  if (insta) return { platform: 'Instagram', embedUrl: `https://www.instagram.com/${insta[1]}/${insta[2]}/embed` }
  if (/(^|\.)facebook\.com|fb\.watch/.test(url)) {
    // The embed code's own <iframe src> is already a ready-to-use
    // plugin URL — re-wrapping it in another href= layer would point
    // the plugin at itself instead of the video.
    if (url.includes('/plugins/video.php')) return { platform: 'Facebook', embedUrl: url }
    return { platform: 'Facebook', embedUrl: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(url)}&show_text=false` }
  }
  return null
}
type TimeEntry = { id: string; project_id: string; phase: string; hours: number; person: string | null; entry_date: string; note: string | null; created_at: string; started_at: string | null; ended_at: string | null; billable: boolean }
type ClientOption = { id: string; name: string; email: string; phone: string | null; company: string | null; category: string; agency_id: string | null }
const TIME_PHASES = ['Pre-Production', 'Shooting', 'Editing']

function briefTemplate(title: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const section = (heading: string, tag: 'p' | 'li', hint: string) =>
    `<h2>${heading}</h2><${tag === 'p' ? 'p' : 'ul><li'} data-placeholder="${esc(hint)}"></${tag === 'p' ? 'p' : 'li></ul'}><hr/>`
  return (
    `<h1>${esc(title)}</h1>` +
    section('Project Overview', 'p', "What's the story behind this shoot, and what outcome are we aiming for?") +
    section('Creative Direction', 'p', 'Describe the visual style, mood, pacing and tone we’re going for...') +
    section('Key Messages', 'li', "What's the single most important thing viewers should take away?") +
    section('Target Audience', 'p', 'Who is this content for, and what do they care about?') +
    section('Audio / Music', 'p', 'Voiceover, music style or reference tracks, or silence?') +
    section('Deliverables', 'li', 'List each deliverable with its format and length...') +
    `<h2>Additional Notes</h2><p data-placeholder="Anything else the team needs to know..."></p>`
  )
}

function shotListTemplate(title: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const section = (heading: string, tag: 'p' | 'li', hint: string) =>
    `<h2>${heading}</h2><${tag === 'p' ? 'p' : 'ul><li'} data-placeholder="${esc(hint)}"></${tag === 'p' ? 'p' : 'li></ul'}><hr/>`
  return (
    `<h1>${esc(title)} — Concept & Shot List</h1>` +
    section('Concept', 'p', "What's the big idea for this piece — the hook, the narrative arc, the overall feel?") +
    section('Shot List', 'li', 'List each shot: angle, movement, subject, approx. duration...') +
    section('Locations / Setups', 'li', 'Each distinct location or setup this shot list covers...') +
    `<h2>Additional Notes</h2><p data-placeholder="Equipment needs, timing constraints, anything else..."></p>`
  )
}

const STAGES =['Enquiry', 'Pre-Production', 'Shooting', 'Post-Production', 'Revisions', 'Awaiting Confirmation', 'Completed']

// Mirrors the client-facing property packages in portal/client/page.tsx so a manually
// added property job records the same package name + price the client would pick.
const PROPERTY_PACKAGES = [
  { name: 'Property Ad', price: 690 },
  { name: 'Content Campaign Package', price: 890 },
  { name: 'The Walkthrough Package', price: 890 },
  { name: 'Lifestyle and Living Package', price: 1280 },
  { name: 'Media Release Package', price: 2480 },
  { name: 'Photo Package', price: 450 },
]
const CUSTOM_PACKAGE_VALUE = '__custom__'

const STAGE_COLORS: Record<string, { color: string; bg: string; border: string }> = {
  'Enquiry': { color: 'rgba(200,194,187,0.55)', bg: 'rgba(200,194,187,0.06)', border: 'rgba(200,194,187,0.15)' },
  'Pre-Production': { color: 'rgba(100,150,220,0.9)', bg: 'rgba(25,45,80,0.4)', border: 'rgba(100,150,220,0.25)' },
  'Shooting': { color: 'rgba(210,175,80,0.9)', bg: 'rgba(65,52,18,0.4)', border: 'rgba(210,175,80,0.25)' },
  'Post-Production': { color: 'rgba(160,100,220,0.9)', bg: 'rgba(50,25,80,0.4)', border: 'rgba(160,100,220,0.25)' },
  'Revisions': { color: 'rgba(220,120,60,0.9)', bg: 'rgba(80,35,15,0.4)', border: 'rgba(220,120,60,0.25)' },
  'Awaiting Confirmation': { color: 'rgba(100,200,130,0.9)', bg: 'rgba(30,70,45,0.4)', border: 'rgba(100,200,130,0.25)' },
  'Completed': { color: 'rgba(100,200,130,0.9)', bg: 'rgba(30,70,45,0.6)', border: 'rgba(100,200,130,0.4)' },
}

type Project = {
  id: string
  created_at: string
  title: string
  client: string
  contact: string
  email: string
  category: string
  address: string
  stage: string
  shoot_date: string
  shoot_dates: ShootDate[]
  draft_due: string
  brief_due: string
  delivery_due: string
  drive_url: string
  progress: number
  from_booking: boolean
  general_notes: string
  studio_brief: string
  shot_list_doc: string
  editor_notes: string
  archived: boolean
  deliverables: string
  reference_url: string
  supplied_info: string
  shoot_window_start: string
  shoot_window_end: string
  form_booking: boolean
  calendar_event_id: string
  notes: string
  client_confirmed: boolean
  confirmed_at: string | null
  amount: number | null
  pre_production_cost: number | null
  invoice_id: string | null
  attachment_urls: { name: string; url: string; size: number }[]
  archived_at: string | null
  delivered_at: string | null
  redelivered_at: string | null
  invoiced_at: string | null
  shooter: string | null
  editor: string | null
  references: ReferenceItem[]
  travel_km: number | null
  created_by_email: string | null
}

function attachmentIcon(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() || ''
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic'].includes(ext)) return '🖼️'
  if (['mp4', 'mov', 'avi', 'webm', 'mkv'].includes(ext)) return '🎬'
  if (ext === 'pdf') return '📄'
  if (['doc', 'docx'].includes(ext)) return '📝'
  return '📎'
}

// Free-typing is still allowed (this stays a plain text field underneath,
// same as before) — the dropdown is just a faster path to the same result:
// pick an existing clients1 row to pull in their email, or create one on
// the spot so this project is linked to a real client record instead of a
// name that happens to match.
function ClientCombobox({ value, options, onChangeText, onSelectClient, onCreateNew, placeholder }: {
  value: string
  options: ClientOption[]
  onChangeText: (v: string) => void
  onSelectClient: (c: ClientOption) => void
  onCreateNew: (typedName: string) => void
  placeholder?: string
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

  const matches = value.trim()
    ? fuzzySearch(value, options, o => [o.name, o.email, o.company], 6)
    : options.slice(0, 6)

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <input
        value={value}
        onChange={e => { onChangeText(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        placeholder={placeholder}
        style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}
      />
      {open && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, zIndex: 30, maxHeight: 220, overflowY: 'auto', background: '#15181d', border: '0.5px solid rgba(200,194,187,0.2)', borderRadius: 4, boxShadow: '0 4px 14px rgba(0,0,0,0.4)' }}>
          {matches.length === 0 && (
            <div style={{ padding: '10px 12px', fontSize: 11, color: 'rgba(200,194,187,0.3)' }}>No matching clients</div>
          )}
          {matches.map(c => (
            <div key={c.id} onClick={() => { onSelectClient(c); setOpen(false) }} style={{ padding: '9px 12px', cursor: 'pointer', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
              <div style={{ fontSize: 12, color: '#C8C2BB', fontWeight: 500 }}>{c.name || c.email}</div>
              <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{c.email}{c.company ? ` · ${c.company}` : ''}</div>
            </div>
          ))}
          <div onClick={() => { onCreateNew(value.trim()); setOpen(false) }} style={{ padding: '9px 12px', cursor: 'pointer', fontSize: 11, letterSpacing: '0.04em', color: 'rgba(100,150,220,0.9)', fontWeight: 500 }}>+ Create new client{value.trim() ? ` "${value.trim()}"` : ''}</div>
        </div>
      )}
    </div>
  )
}

function ProjectsPageInner() {
  const router = useRouter()
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  // Gates the suggested-charge calculator on the Time Tracking tab — Cody's
  // own rate card, not something an editor (e.g. Fin) should see.
  const [userRole, setUserRole] = useState<string | null>(null)
  const [studioEmail, setStudioEmail] = useState<string | null>(null)
  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) return
      setStudioEmail(session.user.email || null)
      const { data: profile } = await supabase.from('profiles').select('role').eq('id', session.user.id).maybeSingle()
      setUserRole(profile?.role || null)
    })
  }, [])
  const [viewMode, setViewMode] = useState<'kanban' | 'list'>('kanban')
  const [showNewModal, setShowNewModal] = useState(false)
  const [filterCat, setFilterCat] = useState('All')
  const [dragId, setDragId] = useState<string | null>(null)
  const searchParams = useSearchParams()
  const [modalProject, setModalProject] = useState<Project | null>(null)
  // Lets triggerCalendarSync read the actual latest calendar_event_id at the
  // moment its debounced timer actually fires, instead of whatever was
  // true back when that keystroke scheduled it — see the comment there.
  const modalProjectRef = useRef<Project | null>(null)
  useEffect(() => { modalProjectRef.current = modalProject }, [modalProject])
  const [modalEditing, setModalEditing] = useState(false)
  const [modalTab, setModalTab] = useState<'overview' | 'brief' | 'internal' | 'history'>('overview')
  useEffect(() => { setModalTab('overview') }, [modalProject?.id])
  // Lets another page deep-link straight to a specific tab (e.g. the Time
  // Tracking page's "view history" links land on History, not the default
  // Job tab) via ?open=<id>&tab=<tabId> — runs right after the reset above
  // so it has the last word for this project-open.
  useEffect(() => {
    if (!modalProject?.id) return
    const tabParam = searchParams.get('tab')
    if (tabParam === 'overview' || tabParam === 'brief' || tabParam === 'internal' || tabParam === 'history') setModalTab(tabParam)
  }, [modalProject?.id, searchParams])
  const [modalSaving, setModalSaving] = useState(false)
  const [modalSaved, setModalSaved] = useState(false)
  const [autoSaveTimer, setAutoSaveTimer] = useState<any>(null)
  const [uploadingAttachment, setUploadingAttachment] = useState(false)
  const [previewAttachment, setPreviewAttachment] = useState<{ name: string; url: string; size: number } | null>(null)
  const [calendarSyncTimer, setCalendarSyncTimer] = useState<any>(null)
  // One debounce timer per additional shoot date (keyed by its own id), same
  // 10s reasoning as triggerCalendarSync below — date/start/end are usually
  // edited as separate fields a few seconds apart.
  const shootDateSyncTimers = useRef<Record<string, any>>({})
  const [notifyTimeModalProject, setNotifyTimeModalProject] = useState<Project | null>(null)
  const [sendingTimeNotif, setSendingTimeNotif] = useState(false)
  const [showMeetingModal, setShowMeetingModal] = useState(false)
  // A meeting no longer has to be about a specific project — "who's it
  // with" is its own choice (an existing client, or someone typed in fresh
  // by name/email), and linking a project is optional on top of that.
  const [meetingSource, setMeetingSource] = useState<'client' | 'new'>('client')
  const [meetingClientEmail, setMeetingClientEmail] = useState('')
  const [meetingContactName, setMeetingContactName] = useState('')
  const [meetingContactEmail, setMeetingContactEmail] = useState('')
  const [meetingClients, setMeetingClients] = useState<{ email: string; name: string }[]>([])
  const [meetingProjectId, setMeetingProjectId] = useState('')
  const [meetingDate, setMeetingDate] = useState('')
  const [meetingStartTime, setMeetingStartTime] = useState('')
  const [meetingEndTime, setMeetingEndTime] = useState('')
  const [bookingMeeting, setBookingMeeting] = useState(false)
  useEffect(() => {
    supabase.from('clients1').select('email, name').order('name', { ascending: true }).then(({ data }) => {
      if (data) setMeetingClients(data)
    })
  }, [])

  // Keeps the Google Calendar event in step whenever the shoot date or time is
  // edited — only once a project actually has a synced event, or is past Enquiry
  // (see createCalendarEventForProject), so this stays quiet for tentative enquiries.
  // 10s (not 1s) because date + start time + end time are usually edited as three
  // separate fields a few seconds apart — too short a window fired early, patching
  // (or creating) a calendar event on every single field instead of once the whole
  // date/time change was actually done.
  function triggerCalendarSync(updatedProject: Project) {
    if (calendarSyncTimer) clearTimeout(calendarSyncTimer)
    const timer = setTimeout(() => {
      // calendar_event_id specifically comes from the live ref, not the
      // snapshot this timer was scheduled with — the snapshot is only as
      // fresh as the keystroke that captured it, and a previous sync's
      // server round trip may have since written a new event id that this
      // one would otherwise miss, creating a second calendar event instead
      // of patching the first.
      const latest = { ...updatedProject, calendar_event_id: modalProjectRef.current?.id === updatedProject.id ? (modalProjectRef.current.calendar_event_id ?? updatedProject.calendar_event_id) : updatedProject.calendar_event_id }
      if (!latest.shoot_date || !latest.shoot_window_start || !latest.shoot_window_end) return
      if (latest.stage === 'Enquiry' && !latest.calendar_event_id) return
      createCalendarEventForProject(latest)
    }, 10000)
    setCalendarSyncTimer(timer)
  }

  function triggerAutoSave(updatedProject: any) {
    if (autoSaveTimer) clearTimeout(autoSaveTimer)
    const timer = setTimeout(async () => {
      if (!updatedProject) return
      await supabase.from('projects1').update({
        title: updatedProject.title, client: updatedProject.client, email: updatedProject.email,
        category: updatedProject.category, address: updatedProject.address, stage: updatedProject.stage,
        shoot_date: updatedProject.shoot_date || null, draft_due: updatedProject.draft_due || null,
        delivery_due: updatedProject.delivery_due || null, drive_url: updatedProject.drive_url,
        shoot_window_start: updatedProject.shoot_window_start || null, shoot_window_end: updatedProject.shoot_window_end || null,
        progress: updatedProject.progress, editor_notes: updatedProject.editor_notes,
        amount: updatedProject.amount === '' ? null : updatedProject.amount,
        // These three drive inputs already called triggerAutoSave but were
        // missing from this whitelist, so picking a shooter/editor or editing
        // Notes looked like it saved (optimistic local state updated) but
        // silently never persisted — reverting on next load.
        shooter: updatedProject.shooter || null, editor: updatedProject.editor || null,
        general_notes: updatedProject.general_notes,
        travel_km: updatedProject.travel_km === '' ? null : updatedProject.travel_km,
        pre_production_cost: updatedProject.pre_production_cost === '' ? null : updatedProject.pre_production_cost,
      }).eq('id', updatedProject.id)
      // Merge in only the fields this function actually persists above — not
      // the whole stale updatedProject snapshot. calendar_event_id in
      // particular is written independently and asynchronously by
      // createCalendarEventForProject (triggered by the same keystroke via
      // triggerCalendarSync's own debounce); spreading the full snapshot here
      // could stomp a calendar_event_id that function had *just* set,
      // reverting it to null in local state — the next date/time edit would
      // then see no event to patch and create a duplicate on Google Calendar
      // instead of updating the original.
      setProjects(p => p.map(proj => proj.id === updatedProject.id ? {
        ...proj,
        title: updatedProject.title, client: updatedProject.client, email: updatedProject.email,
        category: updatedProject.category, address: updatedProject.address, stage: updatedProject.stage,
        shoot_date: updatedProject.shoot_date || null, draft_due: updatedProject.draft_due || null,
        delivery_due: updatedProject.delivery_due || null, drive_url: updatedProject.drive_url,
        shoot_window_start: updatedProject.shoot_window_start || null, shoot_window_end: updatedProject.shoot_window_end || null,
        progress: updatedProject.progress, editor_notes: updatedProject.editor_notes,
        amount: updatedProject.amount === '' ? null : updatedProject.amount,
        shooter: updatedProject.shooter || null, editor: updatedProject.editor || null,
        general_notes: updatedProject.general_notes,
        travel_km: updatedProject.travel_km === '' ? null : updatedProject.travel_km,
        pre_production_cost: updatedProject.pre_production_cost === '' ? null : updatedProject.pre_production_cost,
      } : proj))
      setModalSaved(true)
      setTimeout(() => setModalSaved(false), 2000)
    }, 1000)
    setAutoSaveTimer(timer)
  }

  // Studio-added attachments go straight to the DB (not the debounced
  // autosave, which doesn't carry attachment_urls) — same storage bucket the
  // client's own booking attachments use, so one "Client attachments" panel
  // can hold files either side added.
  async function addProjectAttachments(project: Project, files: FileList) {
    setUploadingAttachment(true)
    try {
      const uploaded: { name: string; url: string; size: number }[] = []
      for (const file of Array.from(files)) {
        const safeName = file.name.replace(/[^a-zA-Z0-9.\-_]/g, '_')
        const path = `${Date.now()}-${safeName}`
        const { error } = await supabase.storage.from('booking-attachments').upload(path, file)
        if (error) { notify('Attachment upload error: ' + error.message, 'error'); continue }
        const { data: { publicUrl } } = supabase.storage.from('booking-attachments').getPublicUrl(path)
        uploaded.push({ name: file.name, url: publicUrl, size: file.size })
      }
      if (uploaded.length === 0) return
      const nextAttachments = [...(project.attachment_urls || []), ...uploaded]
      const { error } = await supabase.from('projects1').update({ attachment_urls: nextAttachments }).eq('id', project.id)
      if (error) { notify('Error saving attachment: ' + error.message, 'error'); return }
      setModalProject(p => p && p.id === project.id ? { ...p, attachment_urls: nextAttachments } : p)
      setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, attachment_urls: nextAttachments } : proj))
    } finally {
      setUploadingAttachment(false)
    }
  }

  async function removeProjectAttachment(project: Project, url: string) {
    const nextAttachments = (project.attachment_urls || []).filter(a => a.url !== url)
    const { error } = await supabase.from('projects1').update({ attachment_urls: nextAttachments }).eq('id', project.id)
    if (error) { notify('Error removing attachment: ' + error.message, 'error'); return }
    setModalProject(p => p && p.id === project.id ? { ...p, attachment_urls: nextAttachments } : p)
    setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, attachment_urls: nextAttachments } : proj))
  }

  // Additional shoot dates — for the uncommon project shot across multiple days/months.
  // The single `shoot_date` field stays the primary/first date; these are extras.
  async function persistShootDates(projectId: string, dates: ShootDate[]) {
    const { error } = await supabase.from('projects1').update({ shoot_dates: dates }).eq('id', projectId)
    if (error) { notify('Error saving shoot date: ' + error.message, 'error'); return }
    setProjects(p => p.map(proj => proj.id === projectId ? { ...proj, shoot_dates: dates } : proj))
  }
  function addShootDate() {
    setModalProject(p => {
      if (!p) return p
      const dates = [...(p.shoot_dates || []), { id: Date.now().toString(), date: '', start_time: '', end_time: '', notes: '' }]
      const u = { ...p, shoot_dates: dates }
      persistShootDates(p.id, dates)
      return u
    })
  }
  function updateShootDate(id: string, field: keyof ShootDate, value: string) {
    setModalProject(p => {
      if (!p) return p
      const dates = (p.shoot_dates || []).map(d => d.id === id ? { ...d, [field]: value } : d)
      const u = { ...p, shoot_dates: dates }
      persistShootDates(p.id, dates)
      if (field === 'date' || field === 'start_time' || field === 'end_time') triggerShootDateCalendarSync(p.id, id)
      return u
    })
  }
  function removeShootDate(id: string) {
    setModalProject(p => {
      if (!p) return p
      const removed = (p.shoot_dates || []).find(d => d.id === id)
      const dates = (p.shoot_dates || []).filter(d => d.id !== id)
      const u = { ...p, shoot_dates: dates }
      persistShootDates(p.id, dates)
      if (shootDateSyncTimers.current[id]) { clearTimeout(shootDateSyncTimers.current[id]); delete shootDateSyncTimers.current[id] }
      if (removed?.calendar_event_id) deleteCalendarEventForShootDate(removed.calendar_event_id)
      return u
    })
  }
  // Mirrors triggerCalendarSync/createCalendarEventForProject below, but per
  // additional-date entry — each one gets its own Google Calendar event,
  // patched in place (via its own calendar_event_id) rather than duplicated
  // on every edit.
  function triggerShootDateCalendarSync(projectId: string, dateId: string) {
    const timers = shootDateSyncTimers.current
    if (timers[dateId]) clearTimeout(timers[dateId])
    timers[dateId] = setTimeout(() => {
      const latestProject = modalProjectRef.current?.id === projectId ? modalProjectRef.current : projects.find(p => p.id === projectId)
      const latestEntry = latestProject?.shoot_dates?.find(d => d.id === dateId)
      if (!latestProject || !latestEntry || !latestEntry.date || !latestEntry.start_time || !latestEntry.end_time) return
      createCalendarEventForShootDate(latestProject, latestEntry)
    }, 10000)
  }
  async function createCalendarEventForShootDate(project: Project, dateEntry: ShootDate) {
    try {
      const res = await fetch('/api/calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Example Content — ${project.title || project.address || 'Shoot'} (additional date)`,
          date: dateEntry.date,
          startTime: dateEntry.start_time,
          endTime: dateEntry.end_time,
          clientEmail: project.email,
          location: project.address || '',
          description: `Additional shoot date for ${project.client || project.email}${dateEntry.notes ? '\n' + dateEntry.notes : ''}`,
          eventId: dateEntry.calendar_event_id || undefined,
        }),
      })
      const data = await res.json()
      if (data.success) {
        notify(dateEntry.calendar_event_id ? 'Additional shoot date updated on Google Calendar' : 'Additional shoot date added to Google Calendar', 'success')
        if (data.eventId && data.eventId !== dateEntry.calendar_event_id) {
          const nextDates = (project.shoot_dates || []).map(d => d.id === dateEntry.id ? { ...d, calendar_event_id: data.eventId } : d)
          await supabase.from('projects1').update({ shoot_dates: nextDates }).eq('id', project.id)
          setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, shoot_dates: nextDates } : proj))
          setModalProject(p => p && p.id === project.id ? { ...p, shoot_dates: nextDates } : p)
        }
      } else if (data.error === 'Not authenticated') {
        const authRes = await fetch('/api/calendar?action=auth_url')
        const { url } = await authRes.json()
        window.open(url, '_blank', 'width=500,height=600')
        function onFocus() {
          window.removeEventListener('focus', onFocus)
          createCalendarEventForShootDate(project, dateEntry)
        }
        window.addEventListener('focus', onFocus)
      } else {
        notify('Calendar error: ' + data.error, 'error')
      }
    } catch (e) {
      console.error(e)
    }
  }
  async function deleteCalendarEventForShootDate(eventId: string) {
    try {
      await fetch('/api/calendar', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventId }) })
    } catch (e) {
      console.error(e)
    }
  }

  // Reference videos (YouTube/Vimeo/Facebook/Instagram) for the shooter or
  // editor to watch against, each with a short note on why it's there —
  // same persist-immediately pattern as shoot_dates above, not swept up in
  // the general debounced autosave.
  async function persistReferences(projectId: string, refs: ReferenceItem[]) {
    const { error } = await supabase.from('projects1').update({ references: refs }).eq('id', projectId)
    if (error) { notify('Error saving reference: ' + error.message, 'error'); return }
    setProjects(p => p.map(proj => proj.id === projectId ? { ...proj, references: refs } : proj))
  }
  function addReference(input: string, note: string) {
    if (!getEmbedInfo(input)) { notify('Only YouTube, Vimeo, Facebook or Instagram links (or their embed code) are supported.', 'error'); return }
    // Stores the clean link either way — paste a plain URL or the full
    // embed code from the platform's own share menu, same result.
    const url = extractUrlFromInput(input)
    setModalProject(p => {
      if (!p) return p
      const refs = [...(p.references || []), { id: Date.now().toString(), url, note }]
      const u = { ...p, references: refs }
      persistReferences(p.id, refs)
      return u
    })
  }
  function updateReferenceNote(id: string, note: string) {
    setModalProject(p => {
      if (!p) return p
      const refs = (p.references || []).map(r => r.id === id ? { ...r, note } : r)
      const u = { ...p, references: refs }
      persistReferences(p.id, refs)
      return u
    })
  }
  function removeReference(id: string) {
    setModalProject(p => {
      if (!p) return p
      const refs = (p.references || []).filter(r => r.id !== id)
      const u = { ...p, references: refs }
      persistReferences(p.id, refs)
      return u
    })
  }

  const [modalFullscreen, setModalFullscreen] = useState(false)
  const [projectFeedback, setProjectFeedback] = useState<any[]>([])
  const [projectHistory, setProjectHistory] = useState<any[]>([])
  const tracker = useTimeTracking()

  const reloadProjectHistory = useCallback((projectId: string) => {
    supabase.from('project_history').select('*').eq('project_id', projectId).order('created_at', { ascending: false })
      .then(({ data }) => setProjectHistory(data || []))
  }, [])

  useEffect(() => {
    if (!modalProject?.id) { setProjectHistory([]); return }
    reloadProjectHistory(modalProject.id)
  }, [modalProject?.id, reloadProjectHistory])

  useEffect(() => {
    if (!modalProject?.id) { setProjectFeedback([]); return }
    supabase.from('video_feedback').select('*').eq('project_id', modalProject.id).order('created_at', { ascending: false })
      .then(({ data }) => setProjectFeedback(data || []))
    // Un-submitted text in the internal-feedback compose box was carrying
    // over into whichever project got opened next (it's just component
    // state, not tied to a project) — cleared here alongside the actual
    // per-project feedback reload so switching projects always starts blank.
    setNewFeedbackMsg('')
    setNewFeedbackAssignee('')
    setNewRefUrl('')
    setNewRefNote('')
  }, [modalProject?.id])

  const [timeEntries, setTimeEntries] = useState<TimeEntry[]>([])
  const [teamOptions, setTeamOptions] = useState<{ name: string; email: string }[]>([])
  const [newTimeEntry, setNewTimeEntry] = useState<{ phase: string; hours: string; person: string; entry_date: string; note: string }>({ phase: 'Editing', hours: '', person: '', entry_date: localDateKey(new Date()), note: '' })
  const [addingTimeEntry, setAddingTimeEntry] = useState(false)

  useEffect(() => {
    supabase.from('team1').select('name, email').eq('active', true).order('created_at', { ascending: true })
      .then(({ data }) => setTeamOptions(data || []))
  }, [])

  const [clientOptions, setClientOptions] = useState<ClientOption[]>([])
  const [agencyOptions, setAgencyOptions] = useState<{ id: string; name: string }[]>([])
  // Which form the "create new client" modal's Save should write back into —
  // the new-project modal's newForm, or the currently-open project's
  // modalProject — since the same picker/modal is used in both places.
  const [clientPickerTarget, setClientPickerTarget] = useState<'new-project' | 'edit-project' | null>(null)
  const [newClientForm, setNewClientForm] = useState({ name: '', email: '', phone: '', company: '', category: 'Property', agency_id: '' })
  const [savingNewClient, setSavingNewClient] = useState(false)

  const loadClientOptions = useCallback(() => {
    supabase.from('clients1').select('id, name, email, phone, company, category, agency_id').order('name', { ascending: true })
      .then(({ data }) => setClientOptions(data || []))
  }, [])

  useEffect(() => {
    loadClientOptions()
    supabase.from('agencies').select('id, name').order('name', { ascending: true }).then(({ data }) => setAgencyOptions(data || []))
  }, [loadClientOptions])

  function openCreateClient(target: 'new-project' | 'edit-project', prefillName: string) {
    setClientPickerTarget(target)
    setNewClientForm({ name: prefillName, email: '', phone: '', company: '', category: 'Property', agency_id: '' })
  }

  async function saveNewClientFromPicker() {
    if (!newClientForm.name.trim()) return
    setSavingNewClient(true)
    const { data, error } = await supabase.from('clients1').insert([{
      name: newClientForm.name.trim(),
      email: newClientForm.email.trim() || null,
      phone: newClientForm.phone.trim() || null,
      company: newClientForm.company.trim() || null,
      category: newClientForm.category,
      agency_id: newClientForm.agency_id || null,
      status: 'active',
    }]).select().single()
    if (error) { notify('Error creating client: ' + error.message, 'error'); setSavingNewClient(false); return }
    setClientOptions(p => [...p, data].sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email)))
    if (data) applyClientSelection(data, clientPickerTarget)
    setClientPickerTarget(null)
    setSavingNewClient(false)
  }

  // Shared by picking an existing client and finishing the "create new
  // client" modal — same fill-in-the-blanks result either way.
  function applyClientSelection(client: ClientOption, target: 'new-project' | 'edit-project' | null) {
    if (target === 'new-project') {
      setNewForm(f => ({ ...f, client: client.name || '', email: client.email || '', category: client.category || f.category }))
    } else if (target === 'edit-project') {
      setModalProject(p => {
        if (!p) return p
        const u = { ...p, client: client.name || '', email: client.email || '' }
        triggerAutoSave(u)
        return u
      })
    }
  }

  const reloadTimeEntries = useCallback((projectId: string) => {
    supabase.from('time_entries').select('*').eq('project_id', projectId).order('entry_date', { ascending: false })
      .then(({ data }) => setTimeEntries(data || []))
  }, [])

  useEffect(() => {
    if (!modalProject?.id) { setTimeEntries([]); return }
    reloadTimeEntries(modalProject.id)
  }, [modalProject?.id, reloadTimeEntries])

  // Reloads the modal's time log right after the live timer for this same
  // project stops, so the newly-recorded entry shows up without needing to
  // close and reopen the project.
  const prevMineRef = useRef<string | null>(null)
  useEffect(() => {
    const wasTrackingThisProject = prevMineRef.current
    prevMineRef.current = tracker.mine?.project_id || null
    if (wasTrackingThisProject && !tracker.mine && modalProject?.id === wasTrackingThisProject) {
      reloadTimeEntries(modalProject.id)
    }
  }, [tracker.mine, modalProject?.id, reloadTimeEntries])

  async function addTimeEntry() {
    if (!modalProject?.id) return
    const hours = parseFloat(newTimeEntry.hours)
    if (!Number.isFinite(hours) || hours <= 0) { notify('Enter a valid number of hours', 'error'); return }
    setAddingTimeEntry(true)
    try {
      const { data, error } = await supabase.from('time_entries').insert([{
        project_id: modalProject.id,
        phase: newTimeEntry.phase,
        hours,
        person: newTimeEntry.person || null,
        entry_date: newTimeEntry.entry_date,
        note: newTimeEntry.note || null,
        billable: true, // project-tied work is billable by default; non-billable
        // time (meetings, admin, training) is logged separately against no
        // project at all, from the team member's own profile.
      }]).select().single()
      if (error) { notify('Error logging time: ' + error.message, 'error'); return }
      setTimeEntries(p => [data, ...p])
      setNewTimeEntry(p => ({ ...p, hours: '', note: '' }))
    } finally {
      setAddingTimeEntry(false)
    }
  }

  async function deleteTimeEntry(id: string) {
    if (!(await confirmDialog('Delete this time entry?'))) return
    await supabase.from('time_entries').delete().eq('id', id)
    setTimeEntries(p => p.filter(t => t.id !== id))
  }

  const [editingTimeEntryId, setEditingTimeEntryId] = useState<string | null>(null)
  const [editingTimeEntryHours, setEditingTimeEntryHours] = useState('')
  async function saveTimeEntryHours(id: string) {
    const hours = parseFloat(editingTimeEntryHours)
    if (!Number.isFinite(hours) || hours <= 0) { notify('Enter a valid number of hours', 'error'); return }
    const { error } = await supabase.from('time_entries').update({ hours }).eq('id', id)
    if (error) { notify('Error updating time: ' + error.message, 'error'); return }
    setTimeEntries(p => p.map(t => t.id === id ? { ...t, hours } : t))
    setEditingTimeEntryId(null)
  }

  async function resolveFeedback(id: string) {
    const fb = projectFeedback.find(f => f.id === id)
    await supabase.from('video_feedback').update({ status: 'resolved' }).eq('id', id)
    setProjectFeedback(p => p.map(f => f.id === id ? { ...f, status: 'resolved' } : f))
    if (fb) await notifyFeedbackResolved(fb)
  }

  // Shared by resolving a single client-feedback item and resolving a whole
  // batch — tells the client their requested change is live, the same email
  // pattern as notify-time-changed (branded, plus an in-app notification),
  // rather than leaving them to notice a quiet status change.
  async function notifyFeedbackResolved(fb: any) {
    if (!fb.client_email || fb.source === 'studio') return
    await supabase.from('notifications').insert([{
      user_email: fb.client_email,
      type: 'feedback_resolved',
      title: 'Your content has been updated',
      message: `The change you asked for${fb.file_name ? ' on "' + fb.file_name + '"' : ''} has been made.`,
      project_id: fb.project_id,
      read: false,
    }])
    try {
      await fetch('/api/notify-feedback-resolved', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientEmail: fb.client_email,
          clientName: fb.client_name,
          projectTitle: modalProject?.title,
          fileName: fb.file_name,
        }),
      })
    } catch (e) { console.error('Feedback-resolved notify error:', e) }
  }

  function formatFeedbackTimestamp(seconds: number): string {
    const m = Math.floor(seconds / 60)
    const s = Math.floor(seconds % 60)
    return `${m}:${s.toString().padStart(2, '0')}`
  }

  // A client can queue up several timestamped notes and send them
  // together as one request — the client portal gives every row in that
  // batch the exact same created_at, which is what's used here to
  // recognise and group them, so the studio sees "Change request — 3
  // items" instead of 3 separate unrelated-looking cards.
  function groupFeedback(items: any[]) {
    const groups = new Map<string, any[]>()
    for (const fb of items) {
      const key = `${fb.file_id}|${fb.client_email}|${fb.created_at}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(fb)
    }
    return Array.from(groups.values())
  }

  async function resolveFeedbackGroup(ids: string[]) {
    const first = projectFeedback.find(f => ids.includes(f.id))
    await supabase.from('video_feedback').update({ status: 'resolved' }).in('id', ids)
    setProjectFeedback(p => p.map(f => ids.includes(f.id) ? { ...f, status: 'resolved' } : f))
    if (first) await notifyFeedbackResolved(first)
  }

  // Lets the studio say "received, we're on it" while a change is still in
  // progress — stored on every row in the batch so it shows next to all of
  // them, same grouping granularity as the resolve buttons above. Sends a
  // lighter-touch "we've seen this" email, distinct from the "it's done"
  // email that only fires on resolve.
  const [feedbackReplyDrafts, setFeedbackReplyDrafts] = useState<Record<string, string>>({})
  const [sendingFeedbackReply, setSendingFeedbackReply] = useState<string | null>(null)
  async function replyToFeedbackGroup(ids: string[], groupKey: string) {
    const text = (feedbackReplyDrafts[groupKey] || '').trim()
    if (!text) return
    setSendingFeedbackReply(groupKey)
    const replied_at = new Date().toISOString()
    const { error } = await supabase.from('video_feedback').update({ reply: text, replied_at }).in('id', ids)
    if (error) { notify('Could not save reply: ' + error.message, 'error'); setSendingFeedbackReply(null); return }
    setProjectFeedback(p => p.map(f => ids.includes(f.id) ? { ...f, reply: text, replied_at } : f))
    const first = projectFeedback.find(f => ids.includes(f.id))
    if (first?.client_email) {
      await supabase.from('notifications').insert([{
        user_email: first.client_email,
        type: 'feedback_reply',
        title: 'We’ve seen your feedback',
        message: `Example Content replied to your feedback${first.file_name ? ' on "' + first.file_name + '"' : ''}.`,
        project_id: first.project_id,
        read: false,
      }])
      try {
        await fetch('/api/notify-feedback-reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientEmail: first.client_email,
            clientName: first.client_name,
            projectTitle: modalProject?.title,
            fileName: first.file_name,
            reply: text,
          }),
        })
      } catch (e) { console.error('Feedback-reply notify error:', e) }
    }
    setFeedbackReplyDrafts(p => ({ ...p, [groupKey]: '' }))
    setSendingFeedbackReply(null)
  }

  // Feedback Cody types in manually (e.g. relayed from an email) rather than
  // submitted by a client — reuses video_feedback (file_id/client_email left
  // null, same shape as the client portal's general project feedback) so it
  // gets the same pending/resolved tracking, tagged `source: 'studio'` so it
  // never counts toward the client-facing Revision Requests widget. Only
  // notifies the assignee — leaving it unassigned is just a private note.
  const [newFeedbackMsg, setNewFeedbackMsg] = useState('')
  const [newFeedbackAssignee, setNewFeedbackAssignee] = useState('')
  const [addingFeedback, setAddingFeedback] = useState(false)
  const [newRefUrl, setNewRefUrl] = useState('')
  const [newRefNote, setNewRefNote] = useState('')

  async function addInternalFeedback(project: Project) {
    if (!newFeedbackMsg.trim()) return
    setAddingFeedback(true)
    const { data, error } = await supabase.from('video_feedback').insert([{
      project_id: project.id,
      file_id: null,
      file_name: null,
      client_email: null,
      client_name: null,
      timestamp_seconds: null,
      message: newFeedbackMsg.trim(),
      source: 'studio',
      assigned_to: newFeedbackAssignee || null,
    }]).select().single()
    if (error) {
      notify('Could not save feedback: ' + error.message, 'error')
      setAddingFeedback(false)
      return
    }
    setProjectFeedback(p => [data, ...p])
    if (newFeedbackAssignee) {
      const assignee = teamOptions.find(t => t.name === newFeedbackAssignee)
      if (assignee?.email) {
        try {
          await fetch('/api/notify-feedback-assigned', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectId: project.id,
              projectTitle: project.title,
              assigneeEmail: assignee.email,
              assigneeName: assignee.name,
              message: newFeedbackMsg.trim(),
            }),
          })
        } catch (e) { console.error('Feedback-assigned notify error:', e) }
      }
    }
    setNewFeedbackMsg('')
    setNewFeedbackAssignee('')
    setAddingFeedback(false)
  }
  const [creatingFolder, setCreatingFolder] = useState(false)

  async function createProjectFolder(proj: Project) {
    setCreatingFolder(true)
    try {
      const res = await fetch('/api/drive/folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: proj.category, client: proj.client, projectTitle: proj.title }),
      })
      const data = await res.json()
      if (data.url) {
        await supabase.from('projects1').update({ drive_url: data.url }).eq('id', proj.id)
        setModalProject(p => p ? { ...p, drive_url: data.url } : p)
        setProjects(p => p.map(pr => pr.id === proj.id ? { ...pr, drive_url: data.url } : pr))
      } else if (data.error === 'Not authenticated') {
        const authRes = await fetch('/api/calendar?action=auth_url')
        const { url } = await authRes.json()
        window.open(url, '_blank', 'width=500,height=600')
        function onFocus() {
          window.removeEventListener('focus', onFocus)
          createProjectFolder(proj)
        }
        window.addEventListener('focus', onFocus)
      } else {
        notify('Drive error: ' + data.error, 'error')
      }
    } catch (e) {
      console.error(e)
    }
    setCreatingFolder(false)
  }

  const [briefDocContent, setBriefDocContent] = useState('')
  const briefEditorRef = useRef<HTMLDivElement>(null)
  const briefContentRef = useRef('') // always holds the latest edited HTML, for the flush-on-leave below (state/refs tied to the editor's DOM node go stale/null once the tab unmounts)
  const briefSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [briefSaving, setBriefSaving] = useState(false)
  const [briefSaved, setBriefSaved] = useState(false)

  // Shot List & Concept doc — a second document living alongside the Brief,
  // switched via docTab. Same editing/autosave/export model as the brief,
  // just its own column (shot_list_doc) and its own pending-save state —
  // the two share one editor DOM node (briefEditorRef) since only one is
  // ever visible at a time, rather than mounting two full toolbars/editors.
  const [docTab, setDocTab] = useState<'brief' | 'shotlist'>('brief')
  const [shotListDocContent, setShotListDocContent] = useState('')
  const shotListContentRef = useRef('')
  const shotListSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [shotListSaving, setShotListSaving] = useState(false)
  const [shotListSaved, setShotListSaved] = useState(false)

  function autoSaveBrief(html: string, projectId: string) {
    if (briefSaveTimerRef.current) clearTimeout(briefSaveTimerRef.current)
    setBriefSaving(true)
    briefSaveTimerRef.current = setTimeout(async () => {
      await supabase.from('projects1').update({ studio_brief: html }).eq('id', projectId)
      setModalProject(p => p ? { ...p, studio_brief: html } : p)
      setProjects(ps => ps.map(pr => pr.id === projectId ? { ...pr, studio_brief: html } : pr))
      briefSaveTimerRef.current = null
      setBriefSaving(false)
      setBriefSaved(true)
      setTimeout(() => setBriefSaved(false), 2000)
    }, 800)
  }

  function autoSaveShotList(html: string, projectId: string) {
    if (shotListSaveTimerRef.current) clearTimeout(shotListSaveTimerRef.current)
    setShotListSaving(true)
    shotListSaveTimerRef.current = setTimeout(async () => {
      await supabase.from('projects1').update({ shot_list_doc: html }).eq('id', projectId)
      setModalProject(p => p ? { ...p, shot_list_doc: html } : p)
      setProjects(ps => ps.map(pr => pr.id === projectId ? { ...pr, shot_list_doc: html } : pr))
      shotListSaveTimerRef.current = null
      setShotListSaving(false)
      setShotListSaved(true)
      setTimeout(() => setShotListSaved(false), 2000)
    }, 800)
  }

  // Branded-PDF export, same mechanism as the quote generator (and
  // pitches/invoices): stash the data in localStorage and open a dedicated
  // print page that reads it and triggers window.print(). Uses the live
  // in-progress content for whichever doc is currently open (briefContentRef
  // / shotListContentRef) rather than modalProject's own field, which can
  // lag up to 800ms behind an edit still mid-debounce.
  function exportDocsAsPdf(which: 'current' | 'both') {
    if (!modalProject) return
    const docs: { label: string; html: string }[] = []
    if (which === 'both' || docTab === 'brief') docs.push({ label: 'Brief', html: docTab === 'brief' ? briefContentRef.current : (modalProject.studio_brief || '') })
    if (which === 'both' || docTab === 'shotlist') docs.push({ label: 'Concept & Shot List', html: docTab === 'shotlist' ? shotListContentRef.current : (modalProject.shot_list_doc || '') })
    localStorage.setItem('project_doc_print_data', JSON.stringify({
      projectTitle: modalProject.title, client: modalProject.client, docs,
    }))
    window.open('/portal/studio/projects/doc-print', '_blank')
  }

  // Loads whichever doc (brief or shot list) into the shared editor when its
  // tab/sub-tab becomes active, and flushes any not-yet-autosaved edit when
  // leaving — otherwise up to 800ms of typing could be lost on a fast
  // tab switch.
  useEffect(() => {
    if (modalTab === 'brief' && modalProject && briefEditorRef.current) {
      if (docTab === 'brief') {
        const content = modalProject.studio_brief && modalProject.studio_brief.startsWith('<') ? modalProject.studio_brief : briefTemplate(modalProject.title)
        setBriefDocContent(content)
        briefContentRef.current = content
        briefEditorRef.current.innerHTML = content
      } else {
        const content = modalProject.shot_list_doc && modalProject.shot_list_doc.startsWith('<') ? modalProject.shot_list_doc : shotListTemplate(modalProject.title)
        setShotListDocContent(content)
        shotListContentRef.current = content
        briefEditorRef.current.innerHTML = content
      }
      briefEditorRef.current.focus()
    }
    const projectId = modalProject?.id
    const activeDocTab = docTab
    return () => {
      if (activeDocTab === 'brief') {
        if (briefSaveTimerRef.current && projectId) {
          clearTimeout(briefSaveTimerRef.current)
          briefSaveTimerRef.current = null
          const html = briefContentRef.current
          supabase.from('projects1').update({ studio_brief: html }).eq('id', projectId)
          setProjects(ps => ps.map(pr => pr.id === projectId ? { ...pr, studio_brief: html } : pr))
        }
      } else {
        if (shotListSaveTimerRef.current && projectId) {
          clearTimeout(shotListSaveTimerRef.current)
          shotListSaveTimerRef.current = null
          const html = shotListContentRef.current
          supabase.from('projects1').update({ shot_list_doc: html }).eq('id', projectId)
          setProjects(ps => ps.map(pr => pr.id === projectId ? { ...pr, shot_list_doc: html } : pr))
        }
      }
    }
  }, [modalTab, docTab, modalProject?.id])
  const [briefLoading, setBriefLoading] = useState(false)
  const [briefGenerated, setBriefGenerated] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [dragOverStage, setDragOverStage] = useState<string | null>(null)
  const [sortBy, setSortBy] = useState<string>('created_at')
  // Defaults on for the list view — most useful ordering for a studio
  // triaging work: what's closest to done at the top, most recently added
  // first within each stage (the latter already falls out of filtered's own
  // default 'created_at' sort below).
  const [groupByStage, setGroupByStage] = useState(true)
  const [projectSearch, setProjectSearch] = useState('')
  const [showProjectSearch, setShowProjectSearch] = useState(false)
  const [saving, setSaving] = useState(false)
  const [sendingInvoice, setSendingInvoice] = useState(false)

  const [newForm, setNewForm] = useState({
    title: '', client: '', contact: '', email: '',
    category: 'Property', stage: 'Enquiry',
    brief_due: '', shoot_window_start: '', shoot_window_end: '',
    shoot_date: '', draft_due: '', delivery_due: '',
    address: '', reference_url: '', supplied_info: '', shoot_package: '',
    custom_package_name: '', custom_price: ''
  })

  useEffect(() => { loadProjects() }, [])

  async function loadProjects() {
    setLoading(true)
    const { data, error } = await supabase.from('projects1').select('*').order('created_at', { ascending: false })
    if (!error && data) {
      setProjects(data)
      const openId = searchParams.get('open')
      if (openId) {
        const proj = data.find((p: Project) => p.id === openId)
        if (proj) { setModalProject(proj); setModalEditing(false) }
      }
    }
    setLoading(false)
  }

  const STAGE_PROGRESS: Record<string, number> = {
    'Enquiry': 0,
    'Pre-Production': 10,
    'Shooting': 35,
    'Post-Production': 65,
    'Revisions': 85,
    'Awaiting Confirmation': 95,
    'Completed': 100,
  }

  function stageForProgress(val: number): string {
    return val >= 100 ? 'Completed' : val >= 95 ? 'Awaiting Confirmation' : val >= 85 ? 'Revisions' : val >= 65 ? 'Post-Production' : val >= 35 ? 'Shooting' : val >= 10 ? 'Pre-Production' : 'Enquiry'
  }

  async function moveProject(id: string, stage: string) {
    const progress = STAGE_PROGRESS[stage]
    setProjects(p => p.map(proj => proj.id === id ? { ...proj, stage, progress } : proj))
    setModalProject(mp => mp && mp.id === id ? { ...mp, stage, progress } : mp)
    await supabase.from('projects1').update({ stage, progress }).eq('id', id)
  }

  function startProgressDrag(e: React.MouseEvent<HTMLDivElement>, project: Project) {
    e.stopPropagation()
    e.preventDefault()
    const track = e.currentTarget
    let latestPct = project.progress
    function pctFromEvent(clientX: number) {
      const rect = track.getBoundingClientRect()
      return Math.max(0, Math.min(100, Math.round(((clientX - rect.left) / rect.width) * 100)))
    }
    function apply(pct: number) {
      latestPct = pct
      const stage = stageForProgress(pct)
      setProjects(p => p.map(pr => pr.id === project.id ? { ...pr, progress: pct, stage } : pr))
      setModalProject(mp => mp && mp.id === project.id ? { ...mp, progress: pct, stage } : mp)
    }
    apply(pctFromEvent(e.clientX))
    function onMove(ev: MouseEvent) { apply(pctFromEvent(ev.clientX)) }
    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      supabase.from('projects1').update({ progress: latestPct, stage: stageForProgress(latestPct) }).eq('id', project.id)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  async function saveModalProject() {
    if (!modalProject) return
    setModalSaving(true)
    const before = projects.find(p => p.id === modalProject.id)
    const { error } = await supabase.from('projects1').update({
      title: modalProject.title,
      client: modalProject.client,
      email: modalProject.email,
      category: modalProject.category,
      address: modalProject.address,
      stage: modalProject.stage,
      shoot_date: modalProject.shoot_date || null,
      draft_due: modalProject.draft_due || null,
      delivery_due: modalProject.delivery_due || null,
      shoot_window_start: modalProject.shoot_window_start || null,
      shoot_window_end: modalProject.shoot_window_end || null,
      drive_url: modalProject.drive_url,
      progress: modalProject.progress,
      amount: modalProject.amount === null || (modalProject.amount as any) === '' ? null : modalProject.amount,
    }).eq('id', modalProject.id)
    if (!error) {
      await logProjectFieldChanges(modalProject.id, before, modalProject, studioEmail)
      await ensureShootTimeEntry(modalProject.id, modalProject.shoot_date, modalProject.shoot_window_start, modalProject.shoot_window_end)
      reloadProjectHistory(modalProject.id)
      reloadTimeEntries(modalProject.id)
      setProjects(p => p.map(proj => proj.id === modalProject.id ? { ...proj, ...modalProject } : proj))
      setModalSaved(true)
      setTimeout(() => setModalSaved(false), 2000)
    }
    setModalSaving(false)
  }

  async function generateProjectBrief(project: Project) {
    if (!project.address) return
    setBriefLoading(true)
    setBriefGenerated(false)
    try {
      const res = await fetch('/api/property-brief', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: project.address, propertyType: 'Luxury residential', shootDate: project.shoot_date }),
      })
      const data = await res.json()
      if (!data.error) {
        await supabase.from('property_briefs').insert([{
          project_id: project.id,
          address: project.address,
          property_data: data.property,
          weather: data.weather,
          mapbox_image_url: data.mapboxImageUrl,
          shoot_date: project.shoot_date,
        }])
        setBriefGenerated(true)
        setTimeout(() => setBriefGenerated(false), 3000)
      }
    } catch (e) { console.error(e) }
    setBriefLoading(false)
  }


  async function deliverProject(project: Project) {
    if (!project.drive_url) return
    if (!(await confirmDialog('Mark this project as delivered and notify the client?'))) return

    const now = new Date().toISOString()
    // First delivery stamps delivered_at; any delivery after that is a
    // redelivery — stamps/updates redelivered_at instead, so the Completed
    // view can show both without the first delivery ever being overwritten.
    const timestampField: 'delivered_at' | 'redelivered_at' = project.delivered_at ? 'redelivered_at' : 'delivered_at'

    // Update project stage to Awaiting Confirmation and progress to 95 — still
    // waiting on the client to confirm/approve before this is Completed.
    await supabase.from('projects1').update({
      stage: 'Awaiting Confirmation',
      progress: 95,
      [timestampField]: now,
    }).eq('id', project.id)
    await logProjectEvent(project.id, 'milestone', timestampField === 'delivered_at' ? 'Marked as delivered' : 'Redelivered to client', studioEmail)

    // Notify the client — in-portal notification + email, both handled
    // server-side. The response tells us whether the email actually sent
    // (Resend also bccs Cody a copy), so the studio gets a real confirmation
    // here rather than just assuming the fetch succeeding means it sent.
    try {
      const res = await fetch('/api/notify-content-delivered', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          projectTitle: project.title || project.address,
          clientName: project.client,
          clientEmail: project.email,
          createdByEmail: project.created_by_email,
          isRedelivery: timestampField === 'redelivered_at',
        }),
      })
      const data = await res.json()
      if (data.emailSent) {
        notify(`Confirmed — ${timestampField === 'redelivered_at' ? 'update' : 'delivery'} email sent to ${project.email}`, 'success')
      } else {
        notify(`Project marked as delivered, but the email to ${project.email} may not have sent — check your inbox`, 'error')
      }
      await logProjectEvent(project.id, 'email', timestampField === 'redelivered_at' ? `Update notification emailed to ${project.email}` : `Delivery notification emailed to ${project.email}`, studioEmail)
    } catch (e) {
      console.error('notify-content-delivered error:', e)
      notify(`Project marked as delivered, but the email to ${project.email} may not have sent — check your inbox`, 'error')
    }

    // A redelivery is the studio's own signal that requested changes have been
    // made — close out any pending revision requests for this project rather
    // than requiring a separate manual "mark resolved" per item first.
    await supabase.from('video_feedback').update({ status: 'resolved' }).eq('project_id', project.id).eq('status', 'pending')
    setProjectFeedback(p => p.map(f => f.status === 'pending' ? { ...f, status: 'resolved' } : f))

    // Update local state
    setModalProject(p => p ? { ...p, stage: 'Awaiting Confirmation', progress: 95, [timestampField]: now } : p)
    setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, stage: 'Awaiting Confirmation', progress: 95, [timestampField]: now } : proj))
    reloadProjectHistory(project.id)
    setModalSaved(true)
    setTimeout(() => setModalSaved(false), 2000)
  }

  // The studio's own sign-off that a delivered project is fully wrapped (no
  // more revisions coming) — this is what actually makes it "ready to
  // invoice", separate from the client having received the delivery.
  async function markProjectCompleted(project: Project) {
    await supabase.from('projects1').update({ stage: 'Completed', progress: 100 }).eq('id', project.id)
    await logProjectEvent(project.id, 'milestone', 'Marked as completed', studioEmail)
    reloadProjectHistory(project.id)
    setModalProject(p => p ? { ...p, stage: 'Completed', progress: 100 } : p)
    setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, stage: 'Completed', progress: 100 } : proj))
    setModalSaved(true)
    setTimeout(() => setModalSaved(false), 2000)
  }

  async function deleteProject(project: Project) {
    const isFromBooking = project.from_booking
    const msg = isFromBooking
      ? 'This project was created from a client booking. Deleting it will remove it from your system but will NOT automatically remove any Google Calendar events. The client will still see it in their portal, labelled as cancelled. Are you sure you want to delete this project?'
      : 'Are you sure you want to permanently delete this project? This cannot be undone.'
    if (!(await confirmDialog(msg))) return

    // A project's originating booking still points at it (bookings1.project_id
    // references projects1), and the client's own portal reads that booking
    // row — not the project — to show them anything at all once the project
    // is gone. Cancel the booking (so they see "Cancelled" instead of the
    // booking just vanishing) and detach it *before* deleting the project,
    // so the delete never trips the foreign key.
    if (isFromBooking) {
      const { data: booking } = await supabase.from('bookings1').select('id').eq('project_id', project.id).maybeSingle()
      if (booking) {
        await supabase.from('bookings1').update({ status: 'cancelled', project_id: null }).eq('id', booking.id)
        try {
          await supabase.from('notifications').insert([{
            user_email: project.email,
            type: 'booking_cancelled',
            title: 'Booking cancelled',
            message: `Your booking for ${project.title || project.address || 'your shoot'} has been cancelled.`,
            project_id: null,
            read: false,
          }])
        } catch (e) { console.error('Cancellation notification error:', e) }
      }
    }

    const { error } = await supabase.from('projects1').delete().eq('id', project.id)
    if (error) { notify('Delete failed: ' + error.message, 'error'); return }
    setProjects(p => p.filter(proj => proj.id !== project.id))
    setModalProject(null)
  }

  async function archiveProject(id: string, archived: boolean) {
    // archived_at drives the 30-day attachment cleanup — cleared on unarchive
    // so a project pulled back out of the archive isn't still on that clock.
    const archived_at = archived ? new Date().toISOString() : null
    await supabase.from('projects1').update({ archived, archived_at }).eq('id', id)
    setProjects(p => p.map(proj => proj.id === id ? { ...proj, archived, archived_at } : proj))
    setModalProject(null)
  }

  async function markConfirmed(project: Project) {
    const confirmed_at = new Date().toISOString()
    const advancingFromEnquiry = project.stage === 'Enquiry'
    const update: Partial<Project> = { client_confirmed: true, confirmed_at }
    if (advancingFromEnquiry) { update.stage = 'Pre-Production'; update.progress = STAGE_PROGRESS['Pre-Production'] }
    await supabase.from('projects1').update(update).eq('id', project.id)
    setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, ...update } : proj))
    setModalProject(p => p && p.id === project.id ? { ...p, ...update } : p)
    // Cancel any pending triggerCalendarSync debounce for this project before
    // firing immediately below — otherwise a date/time edit made just before
    // clicking Confirm fires both calls with neither having a calendar_event_id
    // yet, inserting two separate events instead of one (every later edit then
    // only patches whichever id won the race, leaving the other stranded).
    if (calendarSyncTimer) clearTimeout(calendarSyncTimer)
    const latestEventId = modalProjectRef.current?.id === project.id ? modalProjectRef.current.calendar_event_id : undefined
    createCalendarEventForProject({ ...project, ...update, calendar_event_id: latestEventId || project.calendar_event_id })
  }

  // Puts a manually-added project's shoot on the studio's Google Calendar once it's
  // confirmed, mirroring the event created for confirmed client bookings.
  async function createCalendarEventForProject(project: Project) {
    if (!project.shoot_date || !project.shoot_window_start || !project.shoot_window_end) {
      notify('Add a shoot date and time to this project to also put it on Google Calendar.', 'info')
      return
    }
    try {
      const res = await fetch('/api/calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Example Content — ${project.title || project.address || 'Shoot'}`,
          date: project.shoot_date,
          startTime: project.shoot_window_start,
          endTime: project.shoot_window_end,
          clientEmail: project.email,
          location: project.address || '',
          description: `Confirmed shoot for ${project.client || project.email}${project.deliverables ? '\n' + project.deliverables : ''}`,
          eventId: project.calendar_event_id || undefined,
          projectId: project.id,
        }),
      })
      const data = await res.json()
      if (data.success) {
        notify(project.calendar_event_id ? 'Google Calendar event updated' : 'Shoot added to Google Calendar', 'success')
        // The route itself is now the one that persists calendar_event_id
        // (it re-checks and writes it server-side, right before/after
        // touching Google Calendar) — this just mirrors the result into
        // local state so the UI doesn't need a reload to see it.
        if (data.eventId && data.eventId !== project.calendar_event_id) {
          setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, calendar_event_id: data.eventId } : proj))
          setModalProject(p => p && p.id === project.id ? { ...p, calendar_event_id: data.eventId } : p)
        }
      } else if (data.error === 'Not authenticated') {
        const authRes = await fetch('/api/calendar?action=auth_url')
        const { url } = await authRes.json()
        window.open(url, '_blank', 'width=500,height=600')
        function onFocus() {
          window.removeEventListener('focus', onFocus)
          createCalendarEventForProject(project)
        }
        window.addEventListener('focus', onFocus)
      } else {
        notify('Calendar error: ' + data.error, 'error')
      }
    } catch (e) {
      console.error(e)
    }
  }

  // An explicit, confirmed action — distinct from triggerCalendarSync's
  // silent debounce, which keeps Google Calendar in step on every edit but
  // never tells the client anything beyond Google's own generic attendee
  // email (easy to miss). This flushes any pending edits first, then patches
  // the existing calendar event in place by reusing calendar_event_id —
  // same event, new time, so it updates on both the studio's calendar and
  // the client's own copy of it (they're an attendee) rather than leaving
  // the old time behind as a stray duplicate — and sends a clearly branded
  // email plus an in-app notification on top.
  async function sendTimeChangeNotification(project: Project) {
    if (!project.shoot_date || !project.shoot_window_start || !project.shoot_window_end) {
      notify('Set a shoot date and time before notifying the client.', 'error')
      return
    }
    if (!project.email) {
      notify('This project has no client email on file.', 'error')
      return
    }
    setSendingTimeNotif(true)
    try {
      if (autoSaveTimer) clearTimeout(autoSaveTimer)
      if (calendarSyncTimer) clearTimeout(calendarSyncTimer)
      await supabase.from('projects1').update({
        shoot_date: project.shoot_date,
        shoot_window_start: project.shoot_window_start,
        shoot_window_end: project.shoot_window_end,
      }).eq('id', project.id)

      try {
        const res = await fetch('/api/calendar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: `Example Content — ${project.title || project.address || 'Shoot'}`,
            date: project.shoot_date,
            startTime: project.shoot_window_start,
            endTime: project.shoot_window_end,
            clientEmail: project.email,
            location: project.address || '',
            description: `Confirmed shoot for ${project.client || project.email}`,
            eventId: project.calendar_event_id || undefined,
            projectId: project.id,
          }),
        })
        const data = await res.json()
        if (data.success && data.eventId && data.eventId !== project.calendar_event_id) {
          setProjects(p => p.map(pr => pr.id === project.id ? { ...pr, calendar_event_id: data.eventId } : pr))
          setModalProject(p => p && p.id === project.id ? { ...p, calendar_event_id: data.eventId } : p)
        } else if (!data.success && data.error !== 'Not authenticated') {
          notify('Calendar update failed: ' + data.error, 'error')
        }
      } catch (e) { console.error('Calendar sync error:', e) }

      try {
        await supabase.from('notifications').insert([{
          user_email: project.email,
          type: 'shoot_time_changed',
          title: 'Shoot time updated',
          message: `Your shoot "${project.title || project.address || ''}" has been rescheduled to ${new Date(project.shoot_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} at ${formatTime12(project.shoot_window_start)}.`,
          project_id: project.id,
          read: false,
        }])
      } catch (e) { console.error('Notification insert error:', e) }

      const emailRes = await fetch('/api/notify-time-changed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientEmail: project.email,
          clientName: project.client,
          createdByEmail: project.created_by_email,
          title: project.title || project.address || null,
          location: project.address || '',
          projectId: project.id,
          date: project.shoot_date,
          startTime: project.shoot_window_start,
          endTime: project.shoot_window_end,
        }),
      })
      const emailData = await emailRes.json()
      notify(emailData.emailSent ? 'Client notified of the new time' : 'Calendar updated, but the email failed to send — check Resend is configured', emailData.emailSent ? 'success' : 'error')
      await logProjectEvent(project.id, 'milestone', `Shoot rescheduled to ${new Date(project.shoot_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} at ${formatTime12(project.shoot_window_start)}`, studioEmail)
      if (emailData.emailSent) await logProjectEvent(project.id, 'email', `Reschedule notification emailed to ${project.email}`, studioEmail)
      reloadProjectHistory(project.id)
      setNotifyTimeModalProject(null)
    } finally {
      setSendingTimeNotif(false)
    }
  }

  // Separate from createCalendarEventForProject — this books a planning/scoping
  // call rather than putting a shoot itself on the calendar, so it never touches
  // a project's calendar_event_id or shoot_date. No longer requires a project at
  // all: "who's it with" is resolved from either an existing client or a
  // freshly-typed name/email, and a project link is optional on top of that.
  // Also writes to meetings1 so these show up in their own section on the
  // Schedule page — Google Calendar has no concept of "meeting vs shoot" for us
  // to query back out, so that distinction only exists in our own table.
  async function bookPlanningMeeting() {
    const resolvedName = meetingSource === 'client'
      ? meetingClients.find(c => c.email === meetingClientEmail)?.name || meetingClientEmail
      : meetingContactName.trim()
    const resolvedEmail = meetingSource === 'client' ? meetingClientEmail : meetingContactEmail.trim()
    const linkedProject = projects.find(p => p.id === meetingProjectId) || null
    if (!resolvedEmail || !meetingDate || !meetingStartTime || !meetingEndTime) return
    setBookingMeeting(true)
    try {
      const title = linkedProject ? `Planning call: ${linkedProject.client || linkedProject.title}` : `Planning call: ${resolvedName}`
      const res = await fetch('/api/calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Example Content — ${title}`,
          date: meetingDate,
          startTime: meetingStartTime,
          endTime: meetingEndTime,
          clientEmail: resolvedEmail,
          location: linkedProject?.address || '',
          description: linkedProject ? `Planning call for ${resolvedName}'s shoot — ${linkedProject.title}` : `Planning call with ${resolvedName}`,
        }),
      })
      const data = await res.json()
      if (data.success) {
        const { error: insertError } = await supabase.from('meetings1').insert([{
          title,
          client_name: resolvedName || null,
          client_email: resolvedEmail || null,
          date: meetingDate,
          start_time: meetingStartTime,
          end_time: meetingEndTime,
          calendar_event_id: data.eventId || null,
          project_id: linkedProject?.id || null,
          created_by: studioEmail,
        }])
        if (insertError) console.error('meetings1 insert failed', insertError)
        notify('Meeting booked and added to Google Calendar', 'success')
        setShowMeetingModal(false)
        setMeetingSource('client')
        setMeetingClientEmail('')
        setMeetingContactName('')
        setMeetingContactEmail('')
        setMeetingProjectId('')
        setMeetingDate('')
        setMeetingStartTime('')
        setMeetingEndTime('')
      } else if (data.error === 'Not authenticated') {
        const authRes = await fetch('/api/calendar?action=auth_url')
        const { url } = await authRes.json()
        window.open(url, '_blank', 'width=500,height=600')
        function onFocus() {
          window.removeEventListener('focus', onFocus)
          bookPlanningMeeting()
        }
        window.addEventListener('focus', onFocus)
      } else {
        notify('Calendar error: ' + data.error, 'error')
      }
    } catch (e) {
      console.error(e)
      notify('Failed to book meeting', 'error')
    }
    setBookingMeeting(false)
  }

  async function sendToInvoice(project: Project) {
    if (!project.amount) { notify('Set an amount for this project before sending it to invoice.', 'error'); return }
    setSendingInvoice(true)
    try {
      // Property shoots for an agent who belongs to a managed agency (Lodge,
      // Lugtons, Bayleys, etc.) get grouped onto that agency's own rolling
      // draft invoice instead of the individual agent's — multiple agents at
      // the same agency end up on one monthly invoice, billed to the agency
      // directly. Commercial always stays on the account's own invoice.
      let agency: { id: string; name: string; billing_email: string | null } | null = null
      if (project.category === 'Property' && project.email && project.email.trim()) {
        const { data: clientRow } = await supabase.from('clients1').select('agency_id').eq('email', project.email.trim()).maybeSingle()
        if (clientRow?.agency_id) {
          const { data: agencyRow } = await supabase.from('agencies').select('id, name, billing_email').eq('id', clientRow.agency_id).maybeSingle()
          if (agencyRow) agency = agencyRow
        }
      }
      if (agency && !agency.billing_email) {
        notify(`${agency.name} has no billing email set yet — add one on the Agencies page before invoicing its agents.`, 'error')
        return
      }

      // Only ever reuse an existing draft when there's a real, non-blank
      // identity to match on (the agency, or this project's own client
      // email) — matching on '' or null would silently glom onto whichever
      // OTHER still-open draft happens to also have no identity recorded
      // (e.g. an old internally-added project), which is exactly how
      // unrelated projects ended up stacked onto a different client's
      // invoice. No usable identity means there's nothing safe to match
      // against, so this always starts a fresh invoice instead.
      let invoice: any = null
      let findError: any = null
      if (agency) {
        const res = await supabase.from('invoices1').select('*').eq('agency_id', agency.id).eq('status', 'draft').maybeSingle()
        invoice = res.data
        findError = res.error
      } else if (project.email && project.email.trim()) {
        const res = await supabase.from('invoices1').select('*').eq('client_email', project.email.trim()).eq('status', 'draft').maybeSingle()
        invoice = res.data
        findError = res.error
      }
      if (findError) { notify('Invoice error: ' + findError.message, 'error'); return }
      if (!invoice) {
        const { data: created, error: createError } = await supabase.from('invoices1').insert([agency ? {
          client_email: agency.billing_email, client_name: agency.name, agency_id: agency.id, status: 'draft',
        } : {
          client_email: project.email, client_name: project.client, status: 'draft',
        }]).select().single()
        if (createError || !created) { notify('Invoice error: ' + (createError?.message || 'unknown'), 'error'); return }
        invoice = created
      }
      // Attach only this project as a new line — not every uninvoiced project this
      // client has ever had, just this one plus whatever the draft already holds
      // from earlier deliveries this cycle, so completing one project doesn't sweep
      // in unrelated older ones that were never invoiced for some other reason.
      const invoiced_at = new Date().toISOString()
      const { error: linkError } = await supabase.from('projects1').update({ invoice_id: invoice.id, invoiced_at }).eq('id', project.id)
      if (linkError) { notify('Could not attach this project to the invoice: ' + linkError.message, 'error'); return }
      const { data: existingLines, error: linesError } = await supabase.from('projects1').select('amount').eq('invoice_id', invoice.id)
      if (linesError) { notify('Could not total the invoice: ' + linesError.message, 'error'); return }
      const subtotal = (existingLines || []).reduce((sum, r) => sum + (r.amount || 0), 0)
      const gst = Math.round(subtotal * 0.15 * 100) / 100
      const total = subtotal + gst
      const { error: totalsError } = await supabase.from('invoices1').update({ subtotal, gst, total }).eq('id', invoice.id)
      if (totalsError) { notify('Could not save invoice totals: ' + totalsError.message, 'error'); return }
      setProjects(p => p.map(proj => proj.id === project.id ? { ...proj, invoice_id: invoice.id, invoiced_at } : proj))
      setModalProject(p => p && p.id === project.id ? { ...p, invoice_id: invoice.id, invoiced_at } : p)
      try {
        const res = await xeroAuthedFetch('/api/xero/invoice', { method: 'POST', body: JSON.stringify({ invoiceId: invoice.id }) })
        const xeroData = await res.json()
        // "Xero is not connected" used to be swallowed entirely here — meaning
        // a project could get marked as sent-to-invoice with zero indication
        // it never actually reached Xero as a draft. Now flagged either way,
        // just with a softer tone when Xero being disconnected is the reason.
        if (!res.ok) {
          if (xeroData.error === 'Xero is not connected') notify('Saved locally — Xero isn\'t connected, so no draft invoice was created there', 'error')
          else notify('Xero sync failed: ' + xeroData.error, 'error')
        } else {
          notify(`✓ Xero received the invoice${xeroData.tenantName ? ' — ' + xeroData.tenantName : ''}`, 'success')
        }
      } catch (e) {
        console.warn('Xero sync error:', e)
        notify('Could not reach Xero to sync this invoice — it was saved locally only', 'error')
      }
    } finally {
      setSendingInvoice(false)
    }
  }

  async function addProject() {
    if (!newForm.title || !newForm.client) return
    setSaving(true)
    const { shoot_package, custom_package_name, custom_price, ...formRest } = newForm
    const isCustomPackage = shoot_package === CUSTOM_PACKAGE_VALUE
    const selectedPackage = PROPERTY_PACKAGES.find(p => p.name === shoot_package)
    const resolvedPackageName = isCustomPackage ? custom_package_name : shoot_package
    const resolvedAmount = isCustomPackage ? (parseFloat(custom_price) || null) : (selectedPackage?.price ?? null)
    const { data, error } = await supabase.from('projects1').insert([{
      ...formRest,
      brief_due: null,
      shoot_window_start: newForm.shoot_window_start || null,
      shoot_window_end: newForm.shoot_window_end || null,
      shoot_date: newForm.shoot_date || null,
      draft_due: newForm.draft_due || null,
      delivery_due: newForm.delivery_due || null,
      progress: 0,
      from_booking: false,
      general_notes: newForm.brief_due === 'required' ? 'Property brief required\n\n' + (newForm.supplied_info || '') : (newForm.supplied_info || ''),
      editor_notes: '',
      amount: resolvedAmount,
      deliverables: resolvedPackageName ? 'PACKAGE: ' + resolvedPackageName : '',
    }]).select().single()
    if (error) {
      console.error('Insert error:', error)
      notify('Error saving: ' + error.message, 'error')
    }
    if (!error && data) {
      if (newForm.email) {
        await supabase.from('clients1').upsert([{
          email: newForm.email,
          name: newForm.client,
          category: newForm.category,
        }], { onConflict: 'email', ignoreDuplicates: false })
      }
      await logProjectEvent(data.id, 'created', 'Project created', studioEmail)
      await ensureShootTimeEntry(data.id, data.shoot_date, data.shoot_window_start, data.shoot_window_end)
      setProjects(p => [data, ...p])
      setShowNewModal(false)
      setNewForm({ title: '', client: '', contact: '', email: '', category: 'Property', stage: 'Enquiry', brief_due: '', shoot_window_start: '', shoot_window_end: '', shoot_date: '', draft_due: '', delivery_due: '', address: '', reference_url: '', supplied_info: '', shoot_package: '', custom_package_name: '', custom_price: '' })
      // A project created directly at a stage past Enquiry is already a confirmed job
      // (no separate "Mark confirmed" step applies to it), so sync its shoot to the
      // calendar immediately rather than waiting on a confirmation that'll never happen.
      if (data.stage !== 'Enquiry' && data.shoot_date && data.shoot_window_start && data.shoot_window_end) createCalendarEventForProject(data)
      router.push(`/portal/studio/projects/${data.id}`)
    }
    setSaving(false)
  }

  // Enquiry and Pre-Production are both "waiting on a shoot" columns — whatever
  // the overall sort dropdown is set to, these two always lead with whichever
  // shoot is coming up soonest, since that's the one thing that actually
  // matters day-to-day for a job that hasn't been shot yet.
  const SHOOT_DATE_SORTED_STAGES = ['Enquiry', 'Pre-Production']
  function sortStageProjects(list: Project[], stage: string) {
    if (!SHOOT_DATE_SORTED_STAGES.includes(stage)) return list
    return [...list].sort((a, b) => (a.shoot_date || '9999') < (b.shoot_date || '9999') ? -1 : 1)
  }

  const filtered = projects.filter(p => {
    const matchesCat = filterCat === 'All' || p.category === filterCat
    const matchesArchived = showArchived ? p.archived === true : !p.archived
    return matchesCat && matchesArchived
  }).sort((a, b) => {
    if (showArchived) return new Date(b.archived_at || b.created_at).getTime() - new Date(a.archived_at || a.created_at).getTime()
    if (sortBy === 'shoot_date') return (a.shoot_date || '9999') < (b.shoot_date || '9999') ? -1 : 1
    if (sortBy === 'delivery_due') return (a.delivery_due || '9999') < (b.delivery_due || '9999') ? -1 : 1
    if (sortBy === 'client') return (a.client || '').localeCompare(b.client || '')
    if (sortBy === 'progress') return b.progress - a.progress
    if (sortBy === 'title') return (a.title || '').localeCompare(b.title || '')
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  })

  // Searches every project regardless of the current category/archived
  // filters — this is "find it anywhere", not a refinement of what's on
  // screen — and tolerates typos via fuzzySearch's Levenshtein matching.
  const searchResults = projectSearch.trim()
    ? fuzzySearch(projectSearch, projects, p => [p.title, p.client, p.address], 8)
    : []

  const inp: React.CSSProperties = { background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 4, padding: '9px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }
  const lbl: React.CSSProperties = { fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }

  function StagePill({ stage }: { stage: string }) {
    const c = STAGE_COLORS[stage] || { color: '#C8C2BB', bg: 'rgba(200,194,187,0.1)', border: 'rgba(200,194,187,0.2)' }
    return <span style={{ fontSize: 9, letterSpacing: '0.1em', textTransform: 'uppercase', padding: '3px 9px', borderRadius: 2, background: c.bg, color: c.color, border: `0.5px solid ${c.border}`, whiteSpace: 'nowrap' }}>{stageLabel(stage)}</span>
  }

  function ProjectsTable({ list }: { list: Project[] }) {
    return (
      <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>{['Project', 'Client', 'Category', 'Stage', 'Shoot date', 'Draft due', 'Delivery', 'Progress'].map(h => (
              <th key={h} style={{ fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.25)', padding: '10px 16px', textAlign: 'left', borderBottom: '0.5px solid rgba(200,194,187,0.09)', fontWeight: 400 }}>{h}</th>
            ))}</tr>
          </thead>
          <tbody>
            {list.map((project, i) => {
              const activeTimer = tracker.timers.find(t => t.project_id === project.id)
              return (
              <tr key={project.id} onClick={() => { setModalProject(project); setModalEditing(false) }} style={{ cursor: 'pointer', background: activeTimer ? 'rgba(210,90,90,0.05)' : i % 2 === 0 ? 'transparent' : 'rgba(200,194,187,0.02)' }}>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    {activeTimer && <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'rgba(210,90,90,0.9)', boxShadow: '0 0 5px rgba(210,90,90,0.7)', flexShrink: 0 }} />}
                    <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{project.title}</div>
                  </div>
                  {activeTimer ? <span style={{ fontSize: 9, color: 'rgba(210,90,90,0.8)' }}>{activeTimer.person} tracking · {elapsedLabel(activeTimer.started_at, tracker.now)}</span> : project.from_booking && <span style={{ fontSize: 9, color: 'rgba(100,150,220,0.7)' }}>From booking</span>}
                </td>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 12, color: 'rgba(200,194,187,0.5)' }}>{project.client}</td>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)' }}><span style={{ fontSize: 10, padding: '3px 8px', borderRadius: 2, background: 'rgba(200,194,187,0.08)', color: 'rgba(200,194,187,0.5)', border: '0.5px solid rgba(200,194,187,0.1)' }}>{project.category}</span></td>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)' }}><StagePill stage={project.stage} /></td>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 12, color: 'rgba(200,194,187,0.4)' }}>{formatDate(project.shoot_date)}</td>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 12, color: 'rgba(200,194,187,0.4)' }}>{formatDate(project.draft_due)}</td>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 12, color: 'rgba(200,194,187,0.4)' }}>{formatDate(project.delivery_due)}</td>
                <td style={{ padding: '12px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div draggable={false} onMouseDown={e => startProgressDrag(e, project)} onClick={e => e.stopPropagation()} style={{ flex: 1, height: 6, background: 'rgba(200,194,187,0.07)', borderRadius: 2, cursor: 'ew-resize' }}>
                      <div style={{ height: '100%', width: `${project.progress}%`, background: project.progress === 100 ? 'rgba(100,200,130,0.7)' : '#C8C2BB', opacity: 0.6, borderRadius: 2, pointerEvents: 'none' }} />
                    </div>
                    <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.35)' }}>{project.progress}%</span>
                  </div>
                </td>
              </tr>
              )
            })}
            {list.length === 0 && (
              <tr><td colSpan={8} style={{ padding: '40px 16px', textAlign: 'center', color: 'rgba(200,194,187,0.25)', fontSize: 12 }}>No projects yet — create one above</td></tr>
            )}
          </tbody>
        </table>
      </div>
    )
  }

  function startCardDrag(e: React.MouseEvent, project: Project) {
    e.preventDefault()
    const startX = e.clientX
    const startY = e.clientY
    let dragging = false
    function onMove(ev: MouseEvent) {
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
        dragging = true
        setDragId(project.id)
      }
      if (dragging) {
        const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null
        const col = el?.closest('[data-stage]') as HTMLElement | null
        setDragOverStage(col?.dataset.stage || null)
      }
    }
    function onUp(ev: MouseEvent) {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (dragging) {
        const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null
        const col = el?.closest('[data-stage]') as HTMLElement | null
        const targetStage = col?.dataset.stage
        setDragId(null)
        setDragOverStage(null)
        if (targetStage) moveProject(project.id, targetStage)
      } else {
        setModalProject(project)
        setModalEditing(false)
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  function ProjectCard({ project }: { project: Project }) {
    const activeTimer = tracker.timers.find(t => t.project_id === project.id)
    return (
      <div
        onMouseDown={e => startCardDrag(e, project)}
        style={{ background: activeTimer ? 'rgba(210,90,90,0.05)' : '#1A1F28', border: `0.5px solid ${activeTimer ? 'rgba(210,90,90,0.4)' : dragId === project.id ? '#C8C2BB' : 'rgba(200,194,187,0.09)'}`, borderRadius: 6, padding: '14px 16px', cursor: 'pointer', opacity: dragId === project.id ? 0.5 : 1, transition: 'all 0.15s', userSelect: 'none', WebkitUserSelect: 'none', boxShadow: activeTimer ? '0 0 0 1px rgba(210,90,90,0.15)' : 'none' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB', lineHeight: 1.3, flex: 1, paddingRight: 8 }}>{project.title}</div>
          {project.from_booking && <span style={{ fontSize: 8, letterSpacing: '0.1em', textTransform: 'uppercase', padding: '2px 6px', background: 'rgba(100,150,220,0.15)', color: 'rgba(100,150,220,0.8)', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 2, flexShrink: 0 }}>Booking</span>}
        </div>
        {activeTimer && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'rgba(210,90,90,0.9)', boxShadow: '0 0 5px rgba(210,90,90,0.7)', flexShrink: 0 }} />
            <span style={{ fontSize: 10, color: 'rgba(210,90,90,0.85)' }}>{activeTimer.person} tracking · {elapsedLabel(activeTimer.started_at, tracker.now)}</span>
          </div>
        )}
        <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginBottom: 10 }}>{project.client}</div>
        <div draggable={false} onMouseDown={e => startProgressDrag(e, project)} onClick={e => e.stopPropagation()} style={{ height: 6, background: 'rgba(200,194,187,0.07)', borderRadius: 2, marginBottom: 10, cursor: 'ew-resize' }}>
          <div style={{ height: '100%', width: `${project.progress}%`, background: project.progress === 100 ? 'rgba(100,200,130,0.7)' : '#C8C2BB', opacity: 0.6, borderRadius: 2, pointerEvents: 'none' }} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.3)' }}>{project.shoot_date ? formatDate(project.shoot_date) : 'No shoot date'}</span>
          <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '2px 7px', borderRadius: 2, background: 'rgba(200,194,187,0.08)', color: 'rgba(200,194,187,0.4)', border: '0.5px solid rgba(200,194,187,0.1)' }}>{project.category}</span>
        </div>
      </div>
    )
  }
  if (loading) return (
    <main style={{ background: '#0E1014', minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Geist, sans-serif' }}>
      <div style={{ color: 'rgba(200,194,187,0.4)', fontSize: 13 }}>Loading projects...</div>
    </main>
  )

  return (
    <main style={{ background: '#0E1014', minHeight: '100vh', fontFamily: 'Geist, sans-serif', color: '#C8C2BB', fontSize: 13, display: 'flex' }}>
      <ToastHost />
      <ConfirmHost />
      <StudioSidebar active="projects" />
      <div className="ec-studio-main" style={{ flex: 1, overflowX: 'hidden', minWidth: 0 }}>

      {/* TOPBAR */}
      <div className="ec-toolbar-wrap" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 28px', height: 57, borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F', position: 'sticky', top: 0, zIndex: 20 }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Projects</div>
          <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 1 }}>{projects.filter(p => !p.archived).length} active projects · {projects.filter(p => p.stage === 'Completed' && !p.invoice_id).length} ready to invoice</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <select value={filterCat} onChange={e => setFilterCat(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 12px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', cursor: 'pointer' }}>
              {['All', 'Property', 'Commercial', 'Events', 'Socials'].map(cat => <option key={cat} value={cat}>{cat}</option>)}
            </select>
            <button onClick={() => setShowArchived(!showArchived)} style={{ fontSize: 11, padding: '6px 12px', borderRadius: 4, border: `0.5px solid ${showArchived ? 'rgba(210,175,80,0.4)' : 'rgba(200,194,187,0.15)'}`, background: showArchived ? 'rgba(210,175,80,0.08)' : 'transparent', color: showArchived ? 'rgba(210,175,80,0.9)' : 'rgba(200,194,187,0.35)', cursor: 'pointer', fontFamily: 'inherit' }}>📦 Archived</button>
          </div>
          <select value={sortBy} onChange={e => setSortBy(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 12px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', cursor: 'pointer' }}>
            <option value="created_at">Sort: Recent</option>
            <option value="shoot_date">Sort: Shoot date</option>
            <option value="delivery_due">Sort: Delivery date</option>
            <option value="client">Sort: Client</option>
            <option value="title">Sort: Project name</option>
            <option value="progress">Sort: Progress</option>
          </select>
          {!showArchived && viewMode === 'list' && (
            <button onClick={() => setGroupByStage(!groupByStage)} style={{ fontSize: 11, padding: '6px 12px', borderRadius: 4, border: `0.5px solid ${groupByStage ? '#C8C2BB' : 'rgba(200,194,187,0.15)'}`, background: groupByStage ? 'rgba(200,194,187,0.08)' : 'transparent', color: groupByStage ? '#C8C2BB' : 'rgba(200,194,187,0.35)', cursor: 'pointer', fontFamily: 'inherit' }}>Group by stage</button>
          )}
          {!showArchived && (
          <div style={{ display: 'flex', background: 'rgba(200,194,187,0.06)', borderRadius: 4, padding: 2 }}>
            {(['kanban', 'list'] as const).map(mode => (
              <button key={mode} onClick={() => setViewMode(mode)} style={{ fontSize: 11, padding: '5px 12px', borderRadius: 3, background: viewMode === mode ? 'rgba(200,194,187,0.12)' : 'transparent', color: viewMode === mode ? '#C8C2BB' : 'rgba(200,194,187,0.35)', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>{mode === 'kanban' ? '⬛ Kanban' : '☰ List'}</button>
            ))}
          </div>
          )}
          <button onClick={() => setShowMeetingModal(true)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 16px', borderRadius: 3, background: 'transparent', color: 'rgba(200,194,187,0.7)', border: '0.5px solid rgba(200,194,187,0.2)', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Book a meeting</button>
          <button onClick={() => setShowNewModal(true)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 16px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>+ New project</button>
        </div>
      </div>

      <div style={{ padding: '10px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#10141b', display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ position: 'relative', width: 280, flexShrink: 0 }}>
          <input
            value={projectSearch}
            onChange={e => { setProjectSearch(e.target.value); setShowProjectSearch(true) }}
            onFocus={() => setShowProjectSearch(true)}
            onBlur={() => setTimeout(() => setShowProjectSearch(false), 200)}
            placeholder="Search all projects..."
            style={{ background: 'rgba(200,194,187,0.05)', border: '0.5px solid rgba(200,194,187,0.12)', borderRadius: 4, padding: '7px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}
          />
          {showProjectSearch && projectSearch.trim() && (
            <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, zIndex: 50, overflow: 'hidden', marginTop: 4, maxHeight: 320, overflowY: 'auto', boxShadow: '0 8px 24px rgba(0,0,0,0.4)' }}>
              {searchResults.length === 0 ? (
                <div style={{ padding: '14px', fontSize: 12, color: 'rgba(200,194,187,0.35)' }}>No projects match "{projectSearch}"</div>
              ) : searchResults.map((p, i) => (
                <div
                  key={p.id}
                  onClick={() => { setModalProject(p); setModalEditing(false); setProjectSearch(''); setShowProjectSearch(false) }}
                  style={{ padding: '10px 14px', cursor: 'pointer', borderBottom: i < searchResults.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
                  onMouseEnter={e => (e.currentTarget.style.background = 'rgba(200,194,187,0.05)')}
                  onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12, color: '#C8C2BB', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.title || 'Untitled'}</div>
                    <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.client}{p.address ? ' · ' + p.address : ''}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {p.archived && <span style={{ fontSize: 8, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '2px 6px', borderRadius: 2, background: 'rgba(210,175,80,0.12)', color: 'rgba(210,175,80,0.8)' }}>Archived</span>}
                    <StagePill stage={p.stage} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <TimeTrackerBar projects={projects} person={tracker.person} mine={tracker.mine} others={tracker.others} now={tracker.now} busy={tracker.busy} onStart={tracker.start} onStop={tracker.stop} />
      </div>

      {/* ARCHIVED — always a flat list, production stage no longer applies */}
      {showArchived && (
        <div style={{ padding: 28 }}>
          <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Archived projects</div>
          <ProjectsTable list={filtered} />
        </div>
      )}

      {/* KANBAN */}
      {!showArchived && viewMode === 'kanban' && (
        <div className="ec-kanban" style={{ display: 'grid', gridTemplateColumns: `repeat(${STAGES.length}, 1fr)`, height: 'calc(100vh - 57px)', overflow: 'auto' }}>
          {STAGES.map(stage => {
            const stageProjects = sortStageProjects(filtered.filter(p => p.stage === stage), stage)
            const c = STAGE_COLORS[stage]
            const isOver = dragOverStage === stage
            return (
              <div key={stage} data-stage={stage} style={{ borderRight: '0.5px solid rgba(200,194,187,0.06)', display: 'flex', flexDirection: 'column', background: isOver ? 'rgba(200,194,187,0.03)' : 'transparent', transition: 'background 0.15s', height: '100%' }}>
                <div style={{ padding: '14px 16px 12px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', flexShrink: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div style={{ width: 6, height: 6, borderRadius: '50%', background: c.color }} />
                      <span style={{ fontSize: 11, fontWeight: 500, color: '#C8C2BB' }}>{stageLabel(stage)}</span>
                    </div>
                    <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.3)', background: 'rgba(200,194,187,0.07)', padding: '2px 7px', borderRadius: 10 }}>{stageProjects.length}</span>
                  </div>
                </div>
                <div style={{ flex: 1, overflowY: 'auto', padding: '12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {stageProjects.map(project => <ProjectCard key={project.id} project={project} />)}
                  {stageProjects.length === 0 && (
                    <div style={{ border: '0.5px dashed rgba(200,194,187,0.1)', borderRadius: 6, padding: '24px 16px', textAlign: 'center', color: 'rgba(200,194,187,0.2)', fontSize: 12 }}>Drop here</div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* LIST */}
      {!showArchived && viewMode === 'list' && (
        <div style={{ padding: 28 }}>
          {groupByStage ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {/* Closest-to-done first — the reverse of the kanban's
                  pipeline order (Enquiry → Completed), since triaging a
                  list wants "what's nearly out the door" at the top. */}
              {[...STAGES].reverse().map(stage => {
                const stageProjects = sortStageProjects(filtered.filter(p => p.stage === stage), stage)
                if (stageProjects.length === 0) return null
                const sc = STAGE_COLORS[stage] || { color: '#C8C2BB', border: 'rgba(200,194,187,0.2)' }
                return (
                  <div key={stage}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                      <div style={{ width: 8, height: 8, borderRadius: '50%', background: sc.color }} />
                      <span style={{ fontSize: 11, fontWeight: 500, color: sc.color, letterSpacing: '0.08em', textTransform: 'uppercase' }}>{stageLabel(stage)}</span>
                      <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.3)' }}>— {stageProjects.length} project{stageProjects.length !== 1 ? 's' : ''}</span>
                    </div>
                    <div style={{ background: '#1A1F28', border: `0.5px solid ${sc.color}33`, borderRadius: 7, overflow: 'hidden' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <tbody>
                          {stageProjects.map((project, i) => (
                            <tr key={project.id} onClick={() => { setModalProject(project); setModalEditing(false) }} style={{ cursor: 'pointer', background: i % 2 === 0 ? 'transparent' : 'rgba(200,194,187,0.02)' }}>
                              <td style={{ padding: '11px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{project.title}</td>
                              <td style={{ padding: '11px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 12, color: 'rgba(200,194,187,0.5)' }}>{project.client}</td>
                              <td style={{ padding: '11px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{formatDate(project.shoot_date)}</td>
                              <td style={{ padding: '11px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)', fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{formatDate(project.delivery_due)}</td>
                              <td style={{ padding: '11px 16px', borderBottom: '0.5px solid rgba(200,194,187,0.05)' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                  <div draggable={false} onMouseDown={e => startProgressDrag(e, project)} onClick={e => e.stopPropagation()} style={{ width: 80, height: 6, background: 'rgba(200,194,187,0.07)', borderRadius: 2, cursor: 'ew-resize' }}>
                                    <div style={{ height: '100%', width: `${project.progress}%`, background: '#C8C2BB', opacity: 0.5, borderRadius: 2, pointerEvents: 'none' }} />
                                  </div>
                                  <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.35)' }}>{project.progress}%</span>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <ProjectsTable list={filtered} />
          )}
        </div>
      )}

      {/* NEW PROJECT MODAL */}
      {showMeetingModal && (() => {
        const resolvedEmail = meetingSource === 'client' ? meetingClientEmail : meetingContactEmail.trim()
        const canSubmit = !!resolvedEmail && !!meetingDate && !!meetingStartTime && !!meetingEndTime && (meetingSource === 'client' || !!meetingContactName.trim())
        return (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
            <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, padding: 28, width: '100%', maxWidth: 460 }}>
              <div style={{ fontSize: 14, fontWeight: 500, color: '#fff', marginBottom: 4 }}>Book a meeting</div>
              <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginBottom: 20 }}>Schedule a planning call — with an existing client, or anyone else by email. Doesn't need to be about a specific project.</div>

              <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
                {(['client', 'new'] as const).map(s => (
                  <button key={s} onClick={() => setMeetingSource(s)} style={{ flex: 1, fontSize: 11, padding: '8px 10px', borderRadius: 3, border: `0.5px solid ${meetingSource === s ? '#C8C2BB' : 'rgba(200,194,187,0.15)'}`, background: meetingSource === s ? 'rgba(200,194,187,0.08)' : 'transparent', color: meetingSource === s ? '#C8C2BB' : 'rgba(200,194,187,0.35)', cursor: 'pointer', fontFamily: 'inherit' }}>{s === 'client' ? 'Existing client' : 'New contact / email'}</button>
                ))}
              </div>

              {meetingSource === 'client' ? (
                <div style={{ marginBottom: 14 }}>
                  <label style={lbl}>Client</label>
                  <select style={inp} value={meetingClientEmail} onChange={e => setMeetingClientEmail(e.target.value)}>
                    <option value="">Select a client...</option>
                    {meetingClients.map(c => <option key={c.email} value={c.email}>{c.name || c.email} — {c.email}</option>)}
                  </select>
                </div>
              ) : (
                <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 14 }}>
                  <div><label style={lbl}>Name</label><input style={inp} value={meetingContactName} onChange={e => setMeetingContactName(e.target.value)} placeholder="Jane Smith" /></div>
                  <div><label style={lbl}>Email</label><input style={inp} type="email" value={meetingContactEmail} onChange={e => setMeetingContactEmail(e.target.value)} placeholder="jane@example.com" /></div>
                </div>
              )}

              <div style={{ marginBottom: 14 }}>
                <label style={lbl}>Link to a project (optional)</label>
                <select style={inp} value={meetingProjectId} onChange={e => setMeetingProjectId(e.target.value)}>
                  <option value="">No project</option>
                  {projects.filter(p => !p.archived).map(p => <option key={p.id} value={p.id}>{p.title} — {p.client}</option>)}
                </select>
              </div>

              <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, marginBottom: 20 }}>
                <div><label style={lbl}>Date</label><input type="date" style={inp} value={meetingDate} onChange={e => setMeetingDate(e.target.value)} /></div>
                <div><label style={lbl}>Start</label><input type="time" style={inp} value={meetingStartTime} onChange={e => setMeetingStartTime(e.target.value)} /></div>
                <div><label style={lbl}>End</label><input type="time" style={inp} value={meetingEndTime} onChange={e => setMeetingEndTime(e.target.value)} /></div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button onClick={() => setShowMeetingModal(false)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: 'transparent', color: 'rgba(200,194,187,0.4)', border: '0.5px solid rgba(200,194,187,0.15)', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
                <button onClick={bookPlanningMeeting} disabled={bookingMeeting || !canSubmit} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: bookingMeeting || !canSubmit ? 'rgba(200,194,187,0.1)' : '#C8C2BB', color: bookingMeeting || !canSubmit ? 'rgba(200,194,187,0.3)' : '#111', border: 'none', cursor: bookingMeeting || !canSubmit ? 'not-allowed' : 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>{bookingMeeting ? 'Booking...' : 'Book meeting'}</button>
              </div>
            </div>
          </div>
        )
      })()}

      {showNewModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 100, display: 'flex', alignItems: modalFullscreen ? 'stretch' : 'center', justifyContent: 'center', padding: modalFullscreen ? 0 : 20 }}>
          <div style={{ background: '#1A1F28', border: modalFullscreen ? 'none' : '0.5px solid rgba(200,194,187,0.15)', borderRadius: modalFullscreen ? 0 : 10, padding: 28, width: '100%', maxWidth: modalFullscreen ? '100%' : 720, maxHeight: modalFullscreen ? '100vh' : '90vh', overflowY: 'auto' as const }}>
            <div style={{ fontSize: 14, fontWeight: 500, color: '#fff', marginBottom: 20 }}>New project</div>
            {/* Category toggle */}
            <div style={{ display: 'flex', gap: 8, marginBottom: 20 }}>
              {['Property', 'Commercial', 'Events', 'Socials'].map(cat => (
                <button key={cat} onClick={() => setNewForm(f => ({ ...f, category: cat, title: cat === 'Property' ? f.address || '' : f.title }))} style={{ fontSize: 11, padding: '7px 14px', borderRadius: 3, border: `0.5px solid ${newForm.category === cat ? '#C8C2BB' : 'rgba(200,194,187,0.15)'}`, background: newForm.category === cat ? 'rgba(200,194,187,0.08)' : 'transparent', color: newForm.category === cat ? '#C8C2BB' : 'rgba(200,194,187,0.35)', cursor: 'pointer', fontFamily: 'inherit' }}>{cat}</button>
              ))}
            </div>
            <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 20 }}>
              {newForm.category === 'Property' ? (
                <>
                  <div style={{ gridColumn: 'span 2' }}>
                    <label style={lbl}>Property address (used as project name)</label>
                    <input style={inp} value={newForm.address} onChange={e => setNewForm(f => ({ ...f, address: e.target.value, title: e.target.value }))} placeholder="e.g. 14 Clifton Rd, Havelock North" />
                  </div>
                  <div style={{ gridColumn: 'span 2' }}>
                    <label style={lbl}>Package</label>
                    <select style={inp} value={newForm.shoot_package} onChange={e => setNewForm(f => ({ ...f, shoot_package: e.target.value }))}>
                      <option value="">Select a package...</option>
                      {PROPERTY_PACKAGES.map(pkg => <option key={pkg.name} value={pkg.name}>{pkg.name} — ${pkg.price.toLocaleString()}</option>)}
                      <option value={CUSTOM_PACKAGE_VALUE}>Custom package...</option>
                    </select>
                  </div>
                  {newForm.shoot_package === CUSTOM_PACKAGE_VALUE && (
                    <>
                      <div>
                        <label style={lbl}>Custom package name</label>
                        <input style={inp} value={newForm.custom_package_name} onChange={e => setNewForm(f => ({ ...f, custom_package_name: e.target.value }))} placeholder="e.g. Half-day shoot — 3 villages" />
                      </div>
                      <div>
                        <label style={lbl}>Price ($)</label>
                        <input style={inp} type="number" min="0" step="0.01" value={newForm.custom_price} onChange={e => setNewForm(f => ({ ...f, custom_price: e.target.value }))} placeholder="0.00" />
                      </div>
                    </>
                  )}
                </>
              ) : (
                <div style={{ gridColumn: 'span 2' }}>
                  <label style={lbl}>Project name</label>
                  <input style={inp} value={newForm.title} onChange={e => setNewForm(f => ({ ...f, title: e.target.value }))} placeholder="e.g. Black Barn Brand Film 2026" />
                </div>
              )}
              <div>
                <label style={lbl}>Client</label>
                <ClientCombobox
                  value={newForm.client}
                  options={clientOptions}
                  onChangeText={v => setNewForm(f => ({ ...f, client: v }))}
                  onSelectClient={c => applyClientSelection(c, 'new-project')}
                  onCreateNew={typedName => openCreateClient('new-project', typedName)}
                  placeholder="e.g. Anya Bliss"
                />
              </div>
              <div><label style={lbl}>Contact person</label><input style={inp} value={newForm.contact} onChange={e => setNewForm(f => ({ ...f, contact: e.target.value }))} placeholder="e.g. James Blackwell" /></div>
              <div style={{ gridColumn: 'span 2' }}><label style={lbl}>Email</label><input style={inp} type="email" value={newForm.email} onChange={e => setNewForm(f => ({ ...f, email: e.target.value }))} placeholder="client@email.com" /></div>
              {newForm.category !== 'Property' && (
                <div style={{ gridColumn: 'span 2' }}><label style={lbl}>Shoot location</label><input style={inp} value={newForm.address} onChange={e => setNewForm(f => ({ ...f, address: e.target.value }))} placeholder="e.g. Auckland CBD, client studio, outdoor location..." /></div>
              )}
              <div><label style={lbl}>Starting stage</label>
                <select style={inp} value={newForm.stage} onChange={e => setNewForm(f => ({ ...f, stage: e.target.value }))}>
                  {STAGES.map(s => <option key={s} value={s}>{stageLabel(s)}</option>)}
                </select>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div onClick={() => setNewForm(f => ({ ...f, brief_due: f.brief_due === 'required' ? '' : 'required' }))} style={{ width: 18, height: 18, borderRadius: 4, border: `1.5px solid ${newForm.brief_due === 'required' ? 'rgba(100,150,220,0.6)' : 'rgba(200,194,187,0.2)'}`, background: newForm.brief_due === 'required' ? 'rgba(100,150,220,0.15)' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
                  {newForm.brief_due === 'required' && <span style={{ fontSize: 10, color: 'rgba(100,150,220,0.9)' }}>✓</span>}
                </div>
                <label style={{ ...lbl, marginBottom: 0, cursor: 'pointer' }} onClick={() => setNewForm(f => ({ ...f, brief_due: f.brief_due === 'required' ? '' : 'required' }))}>Property brief required</label>
              </div>
              <div><label style={lbl}>Requested shoot date</label><input style={inp} type="date" value={newForm.shoot_date} onChange={e => setNewForm(f => ({ ...f, shoot_date: e.target.value }))} min={new Date().toISOString().split('T')[0]} /></div>
              <div><label style={lbl}>Delivery date</label><input style={inp} type="date" value={newForm.delivery_due} onChange={e => setNewForm(f => ({ ...f, delivery_due: e.target.value }))} min={newForm.shoot_date || ''} /></div>
              <div><label style={lbl}>Shoot start time</label><input style={inp} type="time" value={newForm.shoot_window_start} onChange={e => setNewForm(f => ({ ...f, shoot_window_start: e.target.value }))} /></div>
              <div><label style={lbl}>Shoot end time</label><input style={inp} type="time" value={newForm.shoot_window_end} onChange={e => setNewForm(f => ({ ...f, shoot_window_end: e.target.value }))} min={newForm.shoot_window_start || ''} /></div>
              <div style={{ gridColumn: 'span 2' }}><label style={lbl}>Reference link (mood board, style guide, etc.)</label><input style={inp} value={newForm.reference_url} onChange={e => setNewForm(f => ({ ...f, reference_url: e.target.value }))} placeholder="https://..." /></div>
              <div style={{ gridColumn: 'span 2' }}><label style={lbl}>Supplied information</label><textarea style={{ ...inp, resize: 'vertical' as const, lineHeight: 1.65, minHeight: 70 }} value={newForm.supplied_info} onChange={e => setNewForm(f => ({ ...f, supplied_info: e.target.value }))} placeholder="Paste any client-supplied info, brief details, special requirements..." /></div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button onClick={() => setShowNewModal(false)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
              <button onClick={addProject} disabled={saving || !newForm.title || !newForm.client} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: saving || !newForm.title || !newForm.client ? 'rgba(200,194,187,0.1)' : '#C8C2BB', color: saving || !newForm.title || !newForm.client ? 'rgba(200,194,187,0.2)' : '#111', border: 'none', cursor: saving || !newForm.title || !newForm.client ? 'not-allowed' : 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>{saving ? 'Saving...' : 'Create project'}</button>
            </div>
          </div>
        </div>
      )}

      {/* CREATE CLIENT (from the Client picker, new-project or edit-project) */}
      {clientPickerTarget && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 110, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, padding: 28, width: 440, maxWidth: '95vw' }}>
            <div style={{ fontSize: 14, fontWeight: 500, color: '#fff', marginBottom: 20 }}>New client</div>
            <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 20 }}>
              <div><label style={lbl}>Full name</label><input autoFocus style={inp} value={newClientForm.name} onChange={e => setNewClientForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Anya Bliss" /></div>
              <div><label style={lbl}>Email</label><input style={inp} type="email" value={newClientForm.email} onChange={e => setNewClientForm(f => ({ ...f, email: e.target.value }))} placeholder="anya@lugtons.co.nz" /></div>
              <div><label style={lbl}>Phone</label><input style={inp} value={newClientForm.phone} onChange={e => setNewClientForm(f => ({ ...f, phone: e.target.value }))} placeholder="021 123 4567" /></div>
              <div><label style={lbl}>Company</label><input style={inp} value={newClientForm.company} onChange={e => setNewClientForm(f => ({ ...f, company: e.target.value }))} placeholder="e.g. Lugtons" /></div>
              <div>
                <label style={lbl}>Category</label>
                <select style={inp} value={newClientForm.category} onChange={e => setNewClientForm(f => ({ ...f, category: e.target.value }))}>
                  <option>Property</option><option>Commercial</option><option>Events</option><option>Socials</option>
                </select>
              </div>
              <div>
                <label style={lbl}>Agency — groups property invoices</label>
                <select style={inp} value={newClientForm.agency_id} onChange={e => setNewClientForm(f => ({ ...f, agency_id: e.target.value }))}>
                  <option value="">No agency</option>
                  {agencyOptions.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button onClick={() => setClientPickerTarget(null)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
              <button onClick={saveNewClientFromPicker} disabled={savingNewClient || !newClientForm.name.trim()} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: savingNewClient || !newClientForm.name.trim() ? 'rgba(200,194,187,0.1)' : '#C8C2BB', color: savingNewClient || !newClientForm.name.trim() ? 'rgba(200,194,187,0.2)' : '#111', border: 'none', cursor: savingNewClient || !newClientForm.name.trim() ? 'not-allowed' : 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>{savingNewClient ? 'Saving...' : 'Create client'}</button>
            </div>
          </div>
        </div>
      )}

      {/* PROJECT MODAL */}
      {modalProject && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={async e => { if (e.target === e.currentTarget) { await saveModalProject(); setModalProject(null); setModalEditing(false) } }}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, width: '100%', maxWidth: 680, maxHeight: '90vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 24px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', position: 'sticky', top: 0, background: '#1A1F28', zIndex: 1 }}>
              <div style={{ flex: 1, marginRight: 16 }}>
                <input value={modalProject.title} onChange={e => setModalProject(p => { const u = p ? { ...p, title: e.target.value } : p; if (u) triggerAutoSave(u); return u })} placeholder="Project title" style={{ fontSize: 15, fontWeight: 500, color: '#fff', background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '5px 8px', outline: 'none', fontFamily: 'inherit', width: '100%' }} />
                <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 4 }}>{modalProject.client}</div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {modalSaved && <span style={{ fontSize: 11, color: 'rgba(100,200,130,0.8)', letterSpacing: '0.08em', textTransform: 'uppercase' }}>✓ Saved</span>}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button onClick={() => setModalEditing(e => !e)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, border: `0.5px solid ${modalEditing ? 'rgba(100,150,220,0.35)' : 'rgba(200,194,187,0.2)'}`, color: modalEditing ? 'rgba(100,150,220,0.9)' : 'rgba(200,194,187,0.4)', background: modalEditing ? 'rgba(100,150,220,0.08)' : 'rgba(200,194,187,0.06)', cursor: 'pointer', fontFamily: 'inherit' }}>{modalEditing ? 'Done editing' : 'Edit project'}</button>
                  <button onClick={() => deleteProject(modalProject)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.3)', color: 'rgba(210,90,90,0.7)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Delete</button>
                  <button onClick={async () => { await saveModalProject(); setModalProject(null); setModalEditing(false) }} style={{ fontSize: 20, color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', cursor: 'pointer', lineHeight: 1, padding: '0 4px' }}>×</button>
                </div>
              </div>
            </div>
            <div style={{ padding: 24 }}>
              {previewAttachment && (() => {
                const ext = previewAttachment.name.split('.').pop()?.toLowerCase() || ''
                const isImg = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic'].includes(ext)
                const isPdf = ext === 'pdf'
                const isVid = ['mp4', 'mov', 'webm'].includes(ext)
                return (
                  <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', zIndex: 400, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={() => setPreviewAttachment(null)}>
                    <div style={{ position: 'absolute', top: 20, right: 20, display: 'flex', gap: 12, alignItems: 'center' }} onClick={e => e.stopPropagation()}>
                      <a href={previewAttachment.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: '#C8C2BB', color: '#111', textDecoration: 'none', fontFamily: 'inherit', fontWeight: 500 }}>Download</a>
                      <button onClick={() => setPreviewAttachment(null)} style={{ fontSize: 24, color: 'rgba(200,194,187,0.5)', background: 'transparent', border: 'none', cursor: 'pointer' }}>×</button>
                    </div>
                    <div onClick={e => e.stopPropagation()} style={{ width: '100%', maxWidth: isImg ? '90vw' : 900, height: isImg ? 'auto' : '85vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14 }}>
                      {isImg ? (
                        <img src={previewAttachment.url} alt={previewAttachment.name} style={{ maxWidth: '90vw', maxHeight: '82vh', objectFit: 'contain', borderRadius: 6 }} />
                      ) : isPdf ? (
                        <iframe src={previewAttachment.url} style={{ width: '100%', height: '100%', border: 'none', borderRadius: 6, background: '#fff' }} />
                      ) : isVid ? (
                        <video src={previewAttachment.url} controls autoPlay style={{ maxWidth: '90vw', maxHeight: '82vh', borderRadius: 6 }} />
                      ) : (
                        <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 8, padding: '40px 48px', textAlign: 'center' }}>
                          <div style={{ fontSize: 32, marginBottom: 14 }}>{attachmentIcon(previewAttachment.name)}</div>
                          <div style={{ fontSize: 13, color: 'rgba(200,194,187,0.6)' }}>No in-browser preview for this file type.</div>
                        </div>
                      )}
                      <div style={{ fontSize: 13, color: 'rgba(200,194,187,0.6)' }}>{previewAttachment.name}</div>
                    </div>
                  </div>
                )
              })()}
              <div style={{ display: 'flex', gap: 4, marginBottom: 20, borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}>
                {[{ id: 'overview', label: 'Job' }, { id: 'brief', label: 'Brief' }, { id: 'internal', label: 'Time tracking' }, { id: 'history', label: 'History' }].map(tab => {
                  const isTrackingThis = tab.id === 'internal' && tracker.timers.some(t => t.project_id === modalProject.id)
                  const activeColor = isTrackingThis ? 'rgba(210,90,90,0.9)' : '#C8C2BB'
                  return (
                    <button key={tab.id} onClick={() => setModalTab(tab.id as any)} style={{ fontSize: 12, padding: '10px 14px', background: 'transparent', border: 'none', borderBottom: `2px solid ${modalTab === tab.id ? activeColor : 'transparent'}`, color: modalTab === tab.id ? activeColor : isTrackingThis ? 'rgba(210,90,90,0.55)' : 'rgba(200,194,187,0.35)', cursor: 'pointer', fontFamily: 'inherit', marginBottom: -1 }}>{tab.label}</button>
                  )
                })}
              </div>
              {modalTab === 'overview' && (
              <>
              <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 20 }}>
                <div>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Client</div>
                  {modalEditing ? (
                    <ClientCombobox
                      value={modalProject.client || ''}
                      options={clientOptions}
                      onChangeText={v => setModalProject(p => { const u = p ? { ...p, client: v } : p; if (u) triggerAutoSave(u); return u })}
                      onSelectClient={c => applyClientSelection(c, 'edit-project')}
                      onCreateNew={typedName => openCreateClient('edit-project', typedName)}
                      placeholder="e.g. Anya Bliss"
                    />
                  ) : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject.client || '—'}</div>}
                </div>
                {[
                  { label: 'Email', key: 'email' as const },
                  { label: modalProject.category === 'Property' ? 'Property address' : 'Shoot location', key: 'address' as const },
                ].map(({ label, key }) => (
                  <div key={key} style={{ gridColumn: key === 'address' ? 'span 2' : 'span 1' }}>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{label}</div>
                    {modalEditing ? <input value={modalProject[key] || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, [key]: e.target.value } : p; if (u) triggerAutoSave(u); return u })} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject[key] || '—'}</div>}
                  </div>
                ))}
              </div>
              <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 20 }}>
                <div>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Amount ($)</div>
                  {modalEditing ? <input type="number" min="0" step="0.01" value={modalProject.amount ?? ''} onChange={e => setModalProject(p => { const u = p ? { ...p, amount: e.target.value === '' ? null : parseFloat(e.target.value) } : p; if (u) triggerAutoSave(u); return u })} placeholder="0.00" style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : modalProject.amount ? (
                    <div style={{ fontSize: 13, color: '#C8C2BB' }}>${modalProject.amount.toLocaleString()}</div>
                  ) : (() => {
                    // No price set yet — fall back to the rate-card estimate
                    // from logged time, travel and pre-production costs,
                    // same number the Time tracking tab's Suggested charge
                    // box shows, so this is never just a blank dash.
                    const estimate = computeSuggestedCost(timeEntries, modalProject.travel_km, modalProject.pre_production_cost)
                    return estimate > 0
                      ? <div style={{ fontSize: 13, color: 'rgba(210,175,80,0.85)' }}>~${estimate.toLocaleString(undefined, { maximumFractionDigits: 0 })} <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>(estimated from time tracking)</span></div>
                      : <div style={{ fontSize: 13, color: '#C8C2BB' }}>—</div>
                  })()}
                </div>
                <div>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Confirmed</div>
                  {modalProject.client_confirmed ? (
                    <div style={{ fontSize: 13, color: 'rgba(100,200,130,0.8)' }}>✓ {modalProject.confirmed_at ? new Date(modalProject.confirmed_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) : 'Yes'}</div>
                  ) : modalProject.stage === 'Enquiry' ? (
                    <button onClick={() => markConfirmed(modalProject)} style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '7px 10px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.35)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', cursor: 'pointer', fontFamily: 'inherit' }}>Mark confirmed</button>
                  ) : <div style={{ fontSize: 13, color: 'rgba(200,194,187,0.25)' }}>—</div>}
                </div>
              </div>
              <div style={{ marginBottom: 20 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>Shoot dates</div>
                  <button onClick={addShootDate} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '4px 10px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>+ Add date</button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="ec-shoot-date-row" style={{ display: 'grid', gridTemplateColumns: '1fr 100px 100px 1fr 24px', gap: 8, alignItems: 'center', background: 'rgba(100,150,220,0.05)', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 5, padding: '8px 10px' }}>
                    <input type="date" value={modalProject.shoot_date || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, shoot_date: e.target.value } : p; if (u) { triggerAutoSave(u); triggerCalendarSync(u) } return u })} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                    <select value={modalProject.shoot_window_start || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, shoot_window_start: e.target.value } : p; if (u) { triggerAutoSave(u); triggerCalendarSync(u) } return u })} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
                      <option value=''>Start</option>
                      {['06:00','06:30','07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                    </select>
                    <select value={modalProject.shoot_window_end || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, shoot_window_end: e.target.value } : p; if (u) { triggerAutoSave(u); triggerCalendarSync(u) } return u })} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
                      <option value=''>End</option>
                      {['07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00','18:30','19:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                    </select>
                    <div style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(100,150,220,0.8)' }}>Main shoot</div>
                    <div />
                  </div>
                  {(modalProject.shoot_dates || []).map(d => (
                    <div key={d.id} className="ec-shoot-date-row" style={{ display: 'grid', gridTemplateColumns: '1fr 100px 100px 1fr 24px', gap: 8, alignItems: 'center', background: 'rgba(200,194,187,0.03)', border: '0.5px solid rgba(200,194,187,0.07)', borderRadius: 5, padding: '8px 10px' }}>
                      <input type="date" value={d.date} onChange={e => updateShootDate(d.id, 'date', e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                      <select value={d.start_time} onChange={e => updateShootDate(d.id, 'start_time', e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
                        <option value=''>Start</option>
                        {['06:00','06:30','07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                      </select>
                      <select value={d.end_time} onChange={e => updateShootDate(d.id, 'end_time', e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
                        <option value=''>End</option>
                        {['07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00','18:30','19:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                      </select>
                      <input value={d.notes} onChange={e => updateShootDate(d.id, 'notes', e.target.value)} placeholder="Notes — e.g. exterior, level 2..." style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                      <button onClick={() => removeShootDate(d.id)} style={{ fontSize: 13, color: 'rgba(210,90,90,0.6)', background: 'transparent', border: 'none', cursor: 'pointer' }}>✕</button>
                    </div>
                  ))}
                </div>
              </div>
              {(modalProject.reference_url || (modalProject.attachment_urls && modalProject.attachment_urls.length > 0)) && (
                <div style={{ marginBottom: 20 }}>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 10 }}>Reference material</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {modalProject.reference_url && (
                      <a href={modalProject.reference_url} target="_blank" rel="noopener noreferrer" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'rgba(100,150,220,0.85)', textDecoration: 'none', background: 'rgba(100,150,220,0.06)', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 4, padding: '8px 10px' }}>
                        🔗 <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{modalProject.reference_url}</span>
                      </a>
                    )}
                    {(modalProject.attachment_urls || []).map((a, ai) => (
                      <div key={ai} onClick={() => setPreviewAttachment(a)} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#C8C2BB', background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.1)', borderRadius: 4, padding: '8px 10px', cursor: 'pointer' }}>
                        <span>{attachmentIcon(a.name)}</span>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 20 }}>
                {[{ label: 'Draft due', key: 'draft_due' as const }, { label: 'Delivery date', key: 'delivery_due' as const }].map(({ label, key }) => (
                  <div key={key}>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{label}</div>
                    {modalEditing ? (
                      <input type="date" value={modalProject[key] || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, [key]: e.target.value } : p; if (u) triggerAutoSave(u); return u })} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} />
                    ) : (
                      <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject[key] ? new Date(modalProject[key] + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}</div>
                    )}
                  </div>
                ))}
              </div>
              {modalProject.shoot_date && modalProject.shoot_window_start && modalProject.shoot_window_end && modalProject.email && (
                <div style={{ marginBottom: 20 }}>
                  <button onClick={() => setNotifyTimeModalProject(modalProject)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.35)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', cursor: 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>Notify client of new time</button>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.35)', marginTop: 6 }}>Updates their calendar invite and sends them an email — use this any time the shoot date or time changes.</div>
                </div>
              )}
              {notifyTimeModalProject && (
                <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 400, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={() => !sendingTimeNotif && setNotifyTimeModalProject(null)}>
                  <div onClick={e => e.stopPropagation()} style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, width: '100%', maxWidth: 420, padding: 26 }}>
                    <div style={{ fontSize: 14, fontWeight: 500, color: '#fff', marginBottom: 10 }}>Notify client of new time?</div>
                    <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.6)', lineHeight: 1.6, marginBottom: 16 }}>
                      This updates their Google Calendar invite in place (same event, new time — nothing stray is left behind on either side) and emails them directly.
                    </div>
                    <div style={{ background: 'rgba(100,150,220,0.06)', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 6, padding: '12px 14px', marginBottom: 20, fontSize: 13, color: '#C8C2BB' }}>
                      {new Date(notifyTimeModalProject.shoot_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
                      <br />
                      {formatTime12(notifyTimeModalProject.shoot_window_start)} – {formatTime12(notifyTimeModalProject.shoot_window_end)}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                      <button disabled={sendingTimeNotif} onClick={() => setNotifyTimeModalProject(null)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '9px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: sendingTimeNotif ? 'not-allowed' : 'pointer', fontFamily: 'inherit' }}>Cancel</button>
                      <button disabled={sendingTimeNotif} onClick={() => sendTimeChangeNotification(notifyTimeModalProject)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '9px 18px', borderRadius: 3, background: sendingTimeNotif ? 'rgba(200,194,187,0.1)' : '#C8C2BB', color: sendingTimeNotif ? 'rgba(200,194,187,0.3)' : '#111', border: 'none', cursor: sendingTimeNotif ? 'not-allowed' : 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>{sendingTimeNotif ? 'Sending...' : 'Send update'}</button>
                    </div>
                  </div>
                </div>
              )}
              {modalProject.deliverables && (
                <div style={{ marginBottom: 20 }}>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 10 }}>Packages & deliverables</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {modalProject.deliverables.split('\n').filter(Boolean).map((d: string, i: number) => {
                      const isPackage = d.startsWith('PACKAGE: ')
                      const isDeliverables = d.startsWith('DELIVERABLES: ')
                      const isAddons = d.startsWith('ADD-ONS: ')
                      const label = isPackage ? 'Shoot package' : isDeliverables ? 'Deliverables' : isAddons ? 'Add-ons' : null
                      const value = d.replace(/^(PACKAGE|DELIVERABLES|ADD-ONS): /, '')
                      if (label) return (
                        <div key={i}>
                          <div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 5 }}>{label}</div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            {value.split(',').map((v: string, j: number) => (
                              <div key={j} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 12px', background: 'rgba(200,194,187,0.04)', borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.08)' }}>
                                <span style={{ fontSize: 10, color: 'rgba(100,200,130,0.7)', flexShrink: 0 }}>✓</span>
                                <span style={{ fontSize: 12, color: '#C8C2BB' }}>{v.trim()}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )
                      return (
                        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 12px', background: 'rgba(200,194,187,0.04)', borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.08)' }}>
                          <span style={{ fontSize: 10, color: 'rgba(100,200,130,0.7)', flexShrink: 0 }}>✓</span>
                          <span style={{ fontSize: 12, color: '#C8C2BB' }}>{d}</span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
              <div style={{ marginBottom: 20 }}>
                {parseLabeledNotes(modalProject.general_notes).length > 1 && (
                  <div style={{ marginBottom: 14 }}>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Client brief</div>
                    <div style={{ background: 'rgba(200,194,187,0.04)', borderRadius: 4, padding: '2px 12px', border: '0.5px solid rgba(200,194,187,0.08)' }}><LabeledNotes text={modalProject.general_notes} /></div>
                  </div>
                )}
                <div>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Studio notes</div>
                  <textarea value={modalProject.general_notes || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, general_notes: e.target.value } : p; if (u) triggerAutoSave(u); return u })} style={{ width: '100%', background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 4, padding: '10px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', lineHeight: 1.7, resize: 'vertical' as const, minHeight: 80 }} placeholder="General notes..." />
                  <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.3)', marginTop: 5 }}>Starts as a copy of the client brief above — edit freely for your own ongoing notes, it won't change what's shown as the original brief.</div>
                </div>
              </div>
              <div style={{ height: 1, background: 'rgba(200,194,187,0.07)', margin: '4px 0 20px' }} />
              <div>
                  {projectFeedback.filter(f => f.source !== 'studio').length > 0 && (
                    <div style={{ marginBottom: 20 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                        <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>Client feedback</div>
                        <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.3)' }}>{projectFeedback.filter(f => f.source !== 'studio' && f.status !== 'resolved').length} pending</span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        {groupFeedback(projectFeedback.filter(f => f.source !== 'studio')).map(group => {
                          const first = group[0]
                          const allResolved = group.every((f: any) => f.status === 'resolved')
                          const pendingIds = group.filter((f: any) => f.status !== 'resolved').map((f: any) => f.id)
                          const groupKey = `${first.file_id}|${first.client_email}|${first.created_at}`
                          const allIds = group.map((f: any) => f.id)
                          return (
                            <div key={groupKey} style={{ background: allResolved ? 'rgba(200,194,187,0.03)' : 'rgba(210,175,80,0.05)', border: `0.5px solid ${allResolved ? 'rgba(200,194,187,0.08)' : 'rgba(210,175,80,0.2)'}`, borderRadius: 5, padding: '10px 12px' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                                <div style={{ fontSize: 11, fontWeight: 500, color: '#C8C2BB' }}>
                                  {first.client_name || first.client_email} · <span style={{ color: 'rgba(200,194,187,0.4)', fontWeight: 400 }}>{first.file_name}{group.length > 1 ? ` · Change request — ${group.length} items` : ` @ ${formatFeedbackTimestamp(first.timestamp_seconds)}`}</span>
                                </div>
                                {allResolved ? (
                                  <span style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(100,200,130,0.8)' }}>✓ Resolved</span>
                                ) : (
                                  <button onClick={() => resolveFeedbackGroup(pendingIds)} style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '3px 8px', borderRadius: 3, border: '0.5px solid rgba(210,175,80,0.3)', color: 'rgba(210,175,80,0.9)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>{group.length > 1 ? 'Mark all resolved' : 'Mark resolved'}</button>
                                )}
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                {group.map((fb: any) => (
                                  <div key={fb.id} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', opacity: fb.status === 'resolved' ? 0.5 : 1 }}>
                                    {group.length > 1 && <span style={{ fontSize: 10, fontWeight: 700, color: '#C8C2BB', background: 'rgba(200,194,187,0.08)', borderRadius: 3, padding: '2px 6px', flexShrink: 0 }}>{formatFeedbackTimestamp(fb.timestamp_seconds)}</span>}
                                    <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.7)', lineHeight: 1.5 }}>{fb.message}</div>
                                  </div>
                                ))}
                              </div>
                              {first.reply ? (
                                <div style={{ marginTop: 8, paddingLeft: 10, borderLeft: '2px solid rgba(100,150,220,0.3)' }}>
                                  <div style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(100,150,220,0.8)', marginBottom: 2 }}>Your reply</div>
                                  <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.7)', lineHeight: 1.5 }}>{first.reply}</div>
                                </div>
                              ) : !allResolved && (
                                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                                  <input value={feedbackReplyDrafts[groupKey] || ''} onChange={e => setFeedbackReplyDrafts(p => ({ ...p, [groupKey]: e.target.value }))} placeholder="Reply — e.g. received, we're working on this..." style={{ flex: 1, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.1)', borderRadius: 4, padding: '7px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                                  <button disabled={sendingFeedbackReply === groupKey || !(feedbackReplyDrafts[groupKey] || '').trim()} onClick={() => replyToFeedbackGroup(allIds, groupKey)} style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '3px 10px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.3)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', cursor: sendingFeedbackReply === groupKey || !(feedbackReplyDrafts[groupKey] || '').trim() ? 'not-allowed' : 'pointer', fontFamily: 'inherit', flexShrink: 0, opacity: sendingFeedbackReply === groupKey || !(feedbackReplyDrafts[groupKey] || '').trim() ? 0.5 : 1 }}>{sendingFeedbackReply === groupKey ? 'Sending...' : 'Reply'}</button>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                  <div style={{ marginBottom: 20 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>Internal feedback</div>
                      {projectFeedback.filter(f => f.source === 'studio' && f.status !== 'resolved').length > 0 && (
                        <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.3)' }}>{projectFeedback.filter(f => f.source === 'studio' && f.status !== 'resolved').length} pending</span>
                      )}
                    </div>
                    {projectFeedback.filter(f => f.source === 'studio').length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
                        {projectFeedback.filter(f => f.source === 'studio').map((fb: any) => (
                          <div key={fb.id} style={{ background: fb.status === 'resolved' ? 'rgba(200,194,187,0.03)' : 'rgba(100,150,220,0.05)', border: `0.5px solid ${fb.status === 'resolved' ? 'rgba(200,194,187,0.08)' : 'rgba(100,150,220,0.2)'}`, borderRadius: 5, padding: '10px 12px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                              <span style={{ fontSize: 10, color: fb.assigned_to ? 'rgba(100,150,220,0.9)' : 'rgba(200,194,187,0.35)' }}>{fb.assigned_to ? `Assigned to ${fb.assigned_to}` : 'Unassigned'}</span>
                              {fb.status === 'resolved' ? (
                                <span style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(100,200,130,0.8)' }}>✓ Resolved</span>
                              ) : (
                                <button onClick={() => resolveFeedbackGroup([fb.id])} style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '3px 8px', borderRadius: 3, border: '0.5px solid rgba(210,175,80,0.3)', color: 'rgba(210,175,80,0.9)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Mark resolved</button>
                              )}
                            </div>
                            <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.7)', lineHeight: 1.5, opacity: fb.status === 'resolved' ? 0.5 : 1 }}>{fb.message}</div>
                          </div>
                        ))}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                      <textarea value={newFeedbackMsg} onChange={e => setNewFeedbackMsg(e.target.value)} placeholder="Log feedback received by email or elsewhere..." style={{ flex: 1, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', lineHeight: 1.5, resize: 'vertical' as const, minHeight: 36 }} />
                      <select value={newFeedbackAssignee} onChange={e => setNewFeedbackAssignee(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', flexShrink: 0, width: 130 }}>
                        <option value="">Unassigned</option>
                        {teamOptions.map(t => <option key={t.name} value={t.name}>{t.name}</option>)}
                      </select>
                      <button disabled={addingFeedback || !newFeedbackMsg.trim()} onClick={() => addInternalFeedback(modalProject)} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.3)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', cursor: addingFeedback || !newFeedbackMsg.trim() ? 'not-allowed' : 'pointer', fontFamily: 'inherit', flexShrink: 0, opacity: addingFeedback || !newFeedbackMsg.trim() ? 0.5 : 1 }}>{addingFeedback ? 'Adding...' : 'Add'}</button>
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Editor notes</div>
                    <textarea value={modalProject.editor_notes || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, editor_notes: e.target.value } : p; if (u) triggerAutoSave(u); return u })} style={{ width: '100%', background: 'rgba(100,150,220,0.03)', border: '0.5px solid rgba(100,150,220,0.12)', borderRadius: 4, padding: '10px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', lineHeight: 1.7, resize: 'vertical' as const, minHeight: 80 }} placeholder="Editor notes..." />
                  </div>
              </div>
              <div style={{ height: 1, background: 'rgba(200,194,187,0.07)', margin: '4px 0 20px' }} />
              <div>
                <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Google Drive</div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input value={modalProject.drive_url || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, drive_url: e.target.value } : p; if (u) triggerAutoSave(u); return u })} placeholder="https://drive.google.com/drive/folders/..." style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', flex: 1 }} />
                  {modalProject.drive_url ? (
                    <a href={modalProject.drive_url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 12px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.3)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', textDecoration: 'none', whiteSpace: 'nowrap' }}>Open ↗</a>
                  ) : (
                    <button disabled={creatingFolder} onClick={() => createProjectFolder(modalProject)} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 12px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.6)', background: 'transparent', cursor: creatingFolder ? 'not-allowed' : 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' }}>
                      {creatingFolder ? 'Creating...' : '+ Create folder'}
                    </button>
                  )}
                </div>
              </div>
              </>
              )}
              {modalTab === 'brief' && (
                <div style={{ marginBottom: 20 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                    <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>Internal document · visible to studio only</div>
                    {(docTab === 'brief' ? (briefSaving || briefSaved) : (shotListSaving || shotListSaved)) && (
                      <span style={{ fontSize: 11, color: (docTab === 'brief' ? briefSaving : shotListSaving) ? 'rgba(210,175,80,0.8)' : 'rgba(100,200,130,0.8)', letterSpacing: '0.08em', textTransform: 'uppercase' }}>{(docTab === 'brief' ? briefSaving : shotListSaving) ? 'Saving...' : '✓ Saved'}</span>
                    )}
                  </div>
                  {/* REFERENCES */}
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 10 }}>References</div>
                  {(modalProject.references || []).length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap' as const, gap: 14, marginBottom: 14 }}>
                      {modalProject.references.map(ref => {
                        const embed = getEmbedInfo(ref.url)
                        return (
                          <div key={ref.id} style={{ width: 'calc(50% - 7px)', minWidth: 260, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 6, overflow: 'hidden' }}>
                            {/* Instagram's embed includes its header + caption, not
                                just the video, so it needs a taller box than the
                                plain 16:9 players — a fixed height with its own
                                scroll is safer than clipping it. */}
                            <div style={{ position: 'relative' as const, width: '100%', aspectRatio: embed?.platform === 'Instagram' ? undefined : '16/9', height: embed?.platform === 'Instagram' ? 460 : undefined, background: '#000', overflow: 'auto' }}>
                              {embed ? (
                                <iframe src={embed.embedUrl} style={embed.platform === 'Instagram' ? { width: '100%', height: '100%', border: 'none' } : { position: 'absolute' as const, inset: 0, width: '100%', height: '100%', border: 'none' }} allow="autoplay; fullscreen; picture-in-picture" allowFullScreen />
                              ) : (
                                <div style={{ position: 'absolute' as const, inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: 'rgba(200,194,187,0.3)' }}>Unsupported link</div>
                              )}
                            </div>
                            <div style={{ padding: 10 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                                <a href={ref.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(100,150,220,0.8)', textDecoration: 'none' }}>{embed?.platform || 'Link'} ↗</a>
                                <button onClick={() => removeReference(ref.id)} style={{ fontSize: 13, color: 'rgba(210,90,90,0.6)', background: 'transparent', border: 'none', cursor: 'pointer', lineHeight: 1 }}>✕</button>
                              </div>
                              <textarea value={ref.note} onChange={e => updateReferenceNote(ref.id, e.target.value)} placeholder="What's this reference for?" style={{ width: '100%', background: 'rgba(0,0,0,0.2)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 4, padding: '7px 9px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', lineHeight: 1.5, resize: 'vertical' as const, minHeight: 48, boxSizing: 'border-box' as const }} />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' as const, marginBottom: 20 }}>
                    <input value={newRefUrl} onChange={e => setNewRefUrl(e.target.value)} placeholder="Paste a YouTube, Vimeo, Facebook or Instagram link (or embed code)..." style={{ flex: '2 1 260px', background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                    <input value={newRefNote} onChange={e => setNewRefNote(e.target.value)} placeholder="Note (optional)" style={{ flex: '1 1 160px', background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                    <button disabled={!newRefUrl.trim()} onClick={() => { addReference(newRefUrl.trim(), newRefNote.trim()); setNewRefUrl(''); setNewRefNote('') }} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: newRefUrl.trim() ? 'rgba(200,194,187,0.7)' : 'rgba(200,194,187,0.25)', background: 'transparent', cursor: newRefUrl.trim() ? 'pointer' : 'not-allowed', fontFamily: 'inherit', flexShrink: 0 }}>+ Add</button>
                  </div>
                  {/* ATTACHMENTS */}
                  <div style={{ background: 'rgba(100,150,220,0.06)', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 6, padding: '14px 16px', marginBottom: 20 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <div style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(100,150,220,0.85)' }}>Attachments ({modalProject.attachment_urls?.length || 0})</div>
                      <label style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '5px 10px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.3)', color: uploadingAttachment ? 'rgba(100,150,220,0.4)' : 'rgba(100,150,220,0.85)', cursor: uploadingAttachment ? 'default' : 'pointer', fontFamily: 'inherit' }}>
                        {uploadingAttachment ? 'Uploading...' : '+ Add'}
                        <input type="file" multiple disabled={uploadingAttachment} style={{ display: 'none' }} onChange={e => { if (e.target.files && e.target.files.length > 0) addProjectAttachments(modalProject, e.target.files); e.target.value = '' }} />
                      </label>
                    </div>
                    {(!modalProject.attachment_urls || modalProject.attachment_urls.length === 0) ? (
                      <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.3)' }}>No attachments yet</div>
                    ) : (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        {modalProject.attachment_urls.map((a, ai) => (
                          <div key={ai} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#C8C2BB', background: 'rgba(200,194,187,0.06)', border: '0.5px solid rgba(200,194,187,0.12)', borderRadius: 4, padding: '6px 6px 6px 10px', maxWidth: 260 }}>
                            <span onClick={() => setPreviewAttachment(a)} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', overflow: 'hidden' }}>
                              <span>{attachmentIcon(a.name)}</span>
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</span>
                            </span>
                            <button onClick={() => removeProjectAttachment(modalProject, a.url)} style={{ fontSize: 12, color: 'rgba(210,90,90,0.6)', background: 'transparent', border: 'none', cursor: 'pointer', flexShrink: 0, padding: '0 2px' }}>✕</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div style={{ height: 1, background: 'rgba(200,194,187,0.07)', margin: '4px 0 20px' }} />
                  {/* DOC SWITCHER — Brief vs. Concept & Shot List, same editor/toolbar underneath */}
                  <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
                    {[{ id: 'brief' as const, label: 'Brief' }, { id: 'shotlist' as const, label: 'Concept & Shot List' }].map(t => (
                      <button key={t.id} onClick={() => setDocTab(t.id)} style={{ fontSize: 11, padding: '7px 14px', borderRadius: 3, border: `0.5px solid ${docTab === t.id ? '#C8C2BB' : 'rgba(200,194,187,0.15)'}`, background: docTab === t.id ? 'rgba(200,194,187,0.08)' : 'transparent', color: docTab === t.id ? '#C8C2BB' : 'rgba(200,194,187,0.35)', cursor: 'pointer', fontFamily: 'inherit' }}>{t.label}</button>
                    ))}
                  </div>
                  {/* TOOLBAR */}
                  <style>{`
                    .brief-tb-btn { font-family: inherit; cursor: pointer; transition: background 0.12s, color 0.12s, border-color 0.12s; }
                    .brief-tb-btn:hover { background: rgba(200,194,187,0.1) !important; color: #C8C2BB !important; border-color: rgba(200,194,187,0.25) !important; }
                    .brief-tb-select { font-family: inherit; cursor: pointer; transition: border-color 0.12s; }
                    .brief-tb-select:hover, .brief-tb-select:focus { border-color: rgba(200,194,187,0.3) !important; }
                    .brief-tb-swatch { cursor: pointer; transition: transform 0.12s, border-color 0.12s; }
                    .brief-tb-swatch:hover { transform: scale(1.15); border-color: rgba(255,255,255,0.5) !important; }
                  `}</style>
                  <div style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' as const, alignItems: 'center', padding: '10px 14px', background: 'rgba(200,194,187,0.035)', borderRadius: 8, border: '0.5px solid rgba(200,194,187,0.09)' }}>
                    <select className="brief-tb-select" onChange={e => { document.execCommand('formatBlock', false, e.target.value); e.target.value = 'p' }} style={{ fontSize: 11, background: 'rgba(0,0,0,0.2)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '5px 8px', color: 'rgba(200,194,187,0.7)', outline: 'none' }}>
                      <option value="p">Paragraph</option>
                      <option value="h1">Heading 1</option>
                      <option value="h2">Heading 2</option>
                      <option value="h3">Heading 3</option>
                      <option value="h4">Heading 4</option>
                    </select>
                    <select className="brief-tb-select" onChange={e => { document.execCommand('fontName', false, e.target.value) }} style={{ fontSize: 11, background: 'rgba(0,0,0,0.2)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '5px 8px', color: 'rgba(200,194,187,0.7)', outline: 'none' }}>
                      <option value="Inter, sans-serif">Sans (Inter)</option>
                      <option value="Georgia, serif">Serif (Georgia)</option>
                      <option value="'Times New Roman', serif">Serif (Times)</option>
                      <option value="Verdana, sans-serif">Sans (Verdana)</option>
                      <option value="ui-monospace, monospace">Mono</option>
                    </select>
                    <div style={{ width: 1, height: 20, background: 'rgba(200,194,187,0.12)', margin: '0 4px' }} />
                    {[
                      { label: 'B', cmd: 'bold', style: { fontWeight: 700 } },
                      { label: 'I', cmd: 'italic', style: { fontStyle: 'italic' } },
                      { label: 'U', cmd: 'underline', style: { textDecoration: 'underline' } },
                    ].map(({ label, cmd, style }) => (
                      <button key={cmd} className="brief-tb-btn" onMouseDown={e => { e.preventDefault(); document.execCommand(cmd) }} style={{ fontSize: 12, padding: '4px 10px', borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.15)', color: 'rgba(200,194,187,0.6)', background: 'transparent', ...style }}>{label}</button>
                    ))}
                    <div style={{ width: 1, height: 20, background: 'rgba(200,194,187,0.12)', margin: '0 4px' }} />
                    {[
                      { color: '#C8C2BB', title: 'Default' },
                      { color: '#E8A87C', title: 'Amber' },
                      { color: '#85C1E9', title: 'Blue' },
                      { color: '#82E0AA', title: 'Green' },
                      { color: '#F1948A', title: 'Red' },
                    ].map(({ color, title }) => (
                      <div key={color} className="brief-tb-swatch" title={title} onMouseDown={e => { e.preventDefault(); document.execCommand('foreColor', false, color) }} style={{ width: 16, height: 16, borderRadius: '50%', background: color, border: '1.5px solid rgba(255,255,255,0.15)' }} />
                    ))}
                    <div style={{ width: 1, height: 20, background: 'rgba(200,194,187,0.12)', margin: '0 4px' }} />
                    {[
                      { label: '• List', cmd: 'insertUnorderedList' },
                      { label: '1. List', cmd: 'insertOrderedList' },
                    ].map(({ label, cmd }) => (
                      <button key={cmd} className="brief-tb-btn" onMouseDown={e => { e.preventDefault(); document.execCommand(cmd) }} style={{ fontSize: 11, padding: '4px 10px', borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.15)', color: 'rgba(200,194,187,0.6)', background: 'transparent' }}>{label}</button>
                    ))}
                    <div style={{ width: 1, height: 20, background: 'rgba(200,194,187,0.12)', margin: '0 4px' }} />
                    <button className="brief-tb-btn" onMouseDown={e => { e.preventDefault(); document.execCommand('insertHorizontalRule') }} style={{ fontSize: 11, padding: '4px 10px', borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.15)', color: 'rgba(200,194,187,0.6)', background: 'transparent' }}>─ Rule</button>
                    <button className="brief-tb-btn" onMouseDown={e => { e.preventDefault(); document.execCommand('removeFormat') }} style={{ fontSize: 11, padding: '4px 10px', borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.15)', color: 'rgba(200,194,187,0.6)', background: 'transparent' }}>✕ Clear</button>
                  </div>
                  {/* EDITOR */}
                  <style>{`
                    .brief-editor h1 { font-size: 26px; font-weight: 800; color: #fff; margin: 24px 0 8px; letter-spacing: -0.02em; text-transform: uppercase; }
                    .brief-editor h2 { font-size: 18px; font-weight: 700; color: #C8C2BB; margin: 20px 0 6px; letter-spacing: -0.01em; }
                    .brief-editor h3 { font-size: 14px; font-weight: 600; color: rgba(200,194,187,0.8); margin: 16px 0 4px; }
                    .brief-editor h4 { font-size: 12px; font-weight: 600; color: rgba(200,194,187,0.6); margin: 12px 0 4px; text-transform: uppercase; letter-spacing: 0.08em; }
                    .brief-editor p { margin: 4px 0; color: rgba(200,194,187,0.7); line-height: 1.8; font-size: 13px; }
                    .brief-editor ul { margin: 6px 0 6px 20px; padding: 0; }
                    .brief-editor ol { margin: 6px 0 6px 20px; padding: 0; }
                    .brief-editor li { color: rgba(200,194,187,0.7); line-height: 1.8; font-size: 13px; margin: 2px 0; }
                    .brief-editor hr { border: none; border-top: 0.5px solid rgba(200,194,187,0.12); margin: 20px 0; }
                    .brief-editor b, .brief-editor strong { color: #C8C2BB; font-weight: 600; }
                    .brief-editor i, .brief-editor em { color: rgba(200,194,187,0.7); }
                    .brief-editor u { text-decoration-color: rgba(200,194,187,0.4); }
                    .brief-editor:focus { outline: none; }
                    .brief-editor p:empty:before, .brief-editor li:empty:before { content: attr(data-placeholder); color: rgba(200,194,187,0.22); pointer-events: none; }
                    .brief-editor:empty:before { content: 'Start writing your brief...'; color: rgba(200,194,187,0.2); }
                  `}</style>
                  <div
                    ref={briefEditorRef}
                    contentEditable
                    suppressContentEditableWarning
                    className="brief-editor"
                    onInput={e => {
                      const html = (e.target as HTMLDivElement).innerHTML
                      if (docTab === 'brief') { setBriefDocContent(html); briefContentRef.current = html; if (modalProject) autoSaveBrief(html, modalProject.id) }
                      else { setShotListDocContent(html); shotListContentRef.current = html; if (modalProject) autoSaveShotList(html, modalProject.id) }
                    }}
                    style={{ background: 'rgba(200,194,187,0.02)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, padding: '24px 32px', fontSize: 13, color: '#C8C2BB', fontFamily: 'Geist, sans-serif', lineHeight: 1.8, outline: 'none', minHeight: 420 }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 16, alignItems: 'center', marginTop: 8 }}>
                    <button onClick={() => navigator.clipboard.writeText(briefEditorRef.current?.innerText || '')} style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)', background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>Copy plain text</button>
                    <button onClick={() => exportDocsAsPdf('current')} style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.5)', background: 'transparent', border: '0.5px solid rgba(200,194,187,0.2)', borderRadius: 3, padding: '6px 12px', cursor: 'pointer', fontFamily: 'inherit' }}>↓ Export as PDF</button>
                    <button onClick={() => exportDocsAsPdf('both')} style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.5)', background: 'transparent', border: '0.5px solid rgba(200,194,187,0.2)', borderRadius: 3, padding: '6px 12px', cursor: 'pointer', fontFamily: 'inherit' }}>↓ Export both as PDF</button>
                  </div>
                </div>
              )}
              {modalTab === 'internal' && (() => {
                const round2 = (n: number) => Math.round(n * 100) / 100
                // t.hours comes back from PostgREST as a string for a numeric
                // column — Number() keeps this a real sum instead of silently
                // string-concatenating across entries.
                const totalHours = round2(timeEntries.reduce((s, t) => s + (Number(t.hours) || 0), 0))
                const byPhase = TIME_PHASES.map(phase => ({ phase, hours: round2(timeEntries.filter(t => t.phase === phase).reduce((s, t) => s + (Number(t.hours) || 0), 0)) }))
                const effectiveRate = totalHours > 0 && modalProject.amount ? modalProject.amount / totalHours : null
                const packageMatch = /^PACKAGE:\s*(.+)$/m.exec(modalProject.deliverables || '')
                const packageEstimate = packageMatch ? PACKAGE_ESTIMATES[packageMatch[1].trim()] : undefined
                const shootHours = byPhase.find(p => p.phase === 'Shooting')?.hours || 0
                const editHours = byPhase.find(p => p.phase === 'Editing')?.hours || 0
                const trackingThis = tracker.mine?.project_id === modalProject.id
                const otherTrackingThis = tracker.others.filter(t => t.project_id === modalProject.id)
                return (
                  <div style={{ marginBottom: 20 }}>
                    <div style={{ height: 1, background: 'rgba(200,194,187,0.07)', margin: '4px 0 20px' }} />
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 10 }}>Time tracking</div>
                    <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 16 }}>
                      {[{ label: 'Shooter', key: 'shooter' as const }, { label: 'Editor', key: 'editor' as const }].map(({ label, key }) => (
                        <div key={key}>
                          <div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{label}</div>
                          <select value={modalProject[key] || ''} onChange={e => setModalProject(p => { const u = p ? { ...p, [key]: e.target.value || null } : p; if (u) triggerAutoSave(u); return u })} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 9px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}>
                            <option value="">— Unassigned —</option>
                            {teamOptions.map(t => <option key={t.name} value={t.name}>{t.name}</option>)}
                          </select>
                        </div>
                      ))}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 16, padding: '12px 14px', borderRadius: 6, background: trackingThis ? 'rgba(210,90,90,0.08)' : 'rgba(200,194,187,0.03)', border: `0.5px solid ${trackingThis ? 'rgba(210,90,90,0.25)' : 'rgba(200,194,187,0.09)'}` }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        {trackingThis ? (
                          <>
                            <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'rgba(210,90,90,0.9)', boxShadow: '0 0 6px rgba(210,90,90,0.7)' }} />
                            <span style={{ fontSize: 12, color: '#C8C2BB' }}>Tracking since {new Date(tracker.mine!.started_at).toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit' })} · {elapsedLabel(tracker.mine!.started_at, tracker.now)}</span>
                          </>
                        ) : otherTrackingThis.length > 0 ? (
                          otherTrackingThis.map(t => (
                            <span key={t.id} style={{ fontSize: 12, color: 'rgba(200,194,187,0.5)' }}><span style={{ width: 7, height: 7, borderRadius: '50%', background: 'rgba(210,90,90,0.8)', display: 'inline-block', marginRight: 8 }} />{t.person} is tracking this now · {elapsedLabel(t.started_at, tracker.now)}</span>
                          ))
                        ) : (
                          <span style={{ fontSize: 12, color: 'rgba(200,194,187,0.35)' }}>Not currently being tracked</span>
                        )}
                      </div>
                      {trackingThis ? (
                        <button disabled={tracker.busy} onClick={tracker.stop} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: 'none', background: '#C8C2BB', color: '#111', cursor: tracker.busy ? 'not-allowed' : 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>Stop tracking</button>
                      ) : (
                        <button disabled={tracker.busy || !!tracker.mine} title={tracker.mine ? 'Stop your current timer first' : ''} onClick={() => tracker.start(modalProject.id, 'Editing')} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.35)', color: 'rgba(210,90,90,0.9)', background: 'rgba(210,90,90,0.08)', cursor: tracker.busy || tracker.mine ? 'not-allowed' : 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>▶ Start tracking</button>
                      )}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap' as const, gap: 12, marginBottom: 20 }}>
                      <div style={{ flex: '1 1 140px', background: 'rgba(200,194,187,0.03)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, padding: '12px 14px' }}>
                        <div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Total hours</div>
                        <div style={{ fontSize: 18, fontWeight: 600, color: '#C8C2BB' }}>{totalHours}h</div>
                      </div>
                      {/* Only phases that actually have time logged — showing every
                          phase at 0h regardless of whether it's used on this project
                          was just noise. */}
                      {byPhase.filter(({ hours }) => hours > 0).map(({ phase, hours }) => (
                        <div key={phase} style={{ flex: '1 1 140px', background: 'rgba(200,194,187,0.03)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, padding: '12px 14px' }}>
                          <div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{phase}</div>
                          <div style={{ fontSize: 18, fontWeight: 600, color: '#C8C2BB' }}>{hours}h</div>
                        </div>
                      ))}
                    </div>
                    {effectiveRate != null && (
                      <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginBottom: 20 }}>Effective hourly rate: <span style={{ color: '#C8C2BB', fontWeight: 500 }}>${effectiveRate.toFixed(0)}/hr</span> (${modalProject.amount?.toLocaleString()} ÷ {totalHours}h)</div>
                    )}
                    {userRole === 'studio' && (() => {
                      const travelKm = modalProject.travel_km ?? 0
                      const travelCost = travelKm * TRAVEL_RATE_PER_KM
                      const preProductionCost = modalProject.pre_production_cost ?? 0
                      const phaseCosts = byPhase.map(({ phase, hours }) => ({ phase, hours, rate: HOURLY_RATES[phase] || 0, cost: hours * (HOURLY_RATES[phase] || 0) }))
                      const suggestedTotal = phaseCosts.reduce((s, p) => s + p.cost, 0) + travelCost + preProductionCost
                      const diff = modalProject.amount != null ? modalProject.amount - suggestedTotal : null
                      return (
                        <div style={{ marginBottom: 20, background: 'rgba(210,175,80,0.05)', border: '0.5px solid rgba(210,175,80,0.2)', borderRadius: 6, padding: '14px 16px' }}>
                          <div style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(210,175,80,0.85)', marginBottom: 10 }}>Suggested charge — your rate card</div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
                            {phaseCosts.filter(p => p.hours > 0).map(p => (
                              <div key={p.phase} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'rgba(200,194,187,0.6)' }}>
                                <span>{p.phase} — {p.hours}h @ ${p.rate}/hr</span>
                                <span style={{ color: '#C8C2BB' }}>${p.cost.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
                              </div>
                            ))}
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: 'rgba(200,194,187,0.6)' }}>
                              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                Travel —
                                <input type="number" min="0" step="1" value={modalProject.travel_km ?? ''} onChange={e => setModalProject(p => { const u = p ? { ...p, travel_km: e.target.value === '' ? null : parseFloat(e.target.value) } : p; if (u) triggerAutoSave(u); return u })} placeholder="0" style={{ width: 60, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '4px 6px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                                km @ ${TRAVEL_RATE_PER_KM}/km
                              </span>
                              <span style={{ color: '#C8C2BB' }}>${travelCost.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: 'rgba(200,194,187,0.6)' }}>
                              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                Pre-production costs — $
                                <input type="number" min="0" step="1" value={modalProject.pre_production_cost ?? ''} onChange={e => setModalProject(p => { const u = p ? { ...p, pre_production_cost: e.target.value === '' ? null : parseFloat(e.target.value) } : p; if (u) triggerAutoSave(u); return u })} placeholder="0" style={{ width: 70, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '4px 6px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                                <span style={{ color: 'rgba(200,194,187,0.35)' }}>flights, permits, hire, etc.</span>
                              </span>
                              <span style={{ color: '#C8C2BB' }}>${preProductionCost.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
                            </div>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 10, borderTop: '0.5px solid rgba(210,175,80,0.15)' }}>
                            <span style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>Suggested total</span>
                            <span style={{ fontSize: 16, fontWeight: 600, color: 'rgba(210,175,80,0.95)' }}>${suggestedTotal.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
                          </div>
                          {diff != null && Math.abs(diff) > 1 && (
                            <div style={{ fontSize: 11, color: diff < 0 ? 'rgba(210,90,90,0.8)' : 'rgba(100,200,130,0.8)', marginTop: 6 }}>
                              {diff < 0
                                ? `$${Math.abs(diff).toLocaleString(undefined, { maximumFractionDigits: 0 })} below your rate card — actually charged $${modalProject.amount!.toLocaleString()}`
                                : `$${diff.toLocaleString(undefined, { maximumFractionDigits: 0 })} above your rate card — actually charged $${modalProject.amount!.toLocaleString()}`}
                            </div>
                          )}
                        </div>
                      )
                    })()}
                    {packageEstimate && (
                      <div style={{ marginBottom: 20 }}>
                        <div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 8 }}>Estimate vs actual — {packageMatch![1].trim()}</div>
                        <div style={{ display: 'flex', flexWrap: 'wrap' as const, gap: 12 }}>
                          {([
                            ['Shooting', shootHours, packageEstimate.shootHours],
                            ['Editing', editHours, packageEstimate.editHours],
                          ] as const).map(([label, actual, estimate]) => {
                            const over = actual > estimate
                            // Was capped at 150, but that's 150% of this bar's
                            // own box (only 100% wide to begin with) — the fill
                            // spilled right out past the rounded edges once over
                            // estimate instead of just maxing out flush with it.
                            const pct = estimate ? Math.min(100, Math.round((actual / estimate) * 100)) : 0
                            return (
                              <div key={label} style={{ flex: '1 1 160px', background: over ? 'rgba(210,90,90,0.05)' : 'rgba(200,194,187,0.03)', border: `0.5px solid ${over ? 'rgba(210,90,90,0.25)' : 'rgba(200,194,187,0.09)'}`, borderRadius: 6, padding: '12px 14px' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                                  <span style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>{label}</span>
                                  <span style={{ fontSize: 10, color: over ? 'rgba(210,90,90,0.8)' : 'rgba(200,194,187,0.35)' }}>{actual.toFixed(1)}h of {estimate}h</span>
                                </div>
                                <div style={{ height: 4, background: 'rgba(200,194,187,0.06)', borderRadius: 2, overflow: 'hidden' }}>
                                  <div style={{ height: '100%', width: `${pct}%`, background: over ? 'rgba(210,90,90,0.6)' : 'rgba(100,200,130,0.5)', borderRadius: 2 }} />
                                </div>
                                {over && <div style={{ fontSize: 10, color: 'rgba(210,90,90,0.75)', marginTop: 4 }}>{(actual - estimate).toFixed(1)}h over</div>}
                              </div>
                            )
                          })}
                          {packageEstimate.travelFee != null && (
                            <div style={{ flex: '1 1 160px', background: 'rgba(200,194,187,0.03)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, padding: '12px 14px' }}>
                              <div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Travel budget</div>
                              <div style={{ fontSize: 18, fontWeight: 600, color: '#C8C2BB' }}>${packageEstimate.travelFee}</div>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    <div style={{ display: 'flex', flexWrap: 'wrap' as const, gap: 8, marginBottom: 14, padding: '10px 12px', background: 'rgba(200,194,187,0.03)', borderRadius: 6, border: '0.5px solid rgba(200,194,187,0.08)' }}>
                      <select value={newTimeEntry.phase} onChange={e => setNewTimeEntry(p => ({ ...p, phase: e.target.value }))} style={{ flex: '1 1 100px', minWidth: 0, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 8px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
                        {TIME_PHASES.map(ph => <option key={ph} value={ph}>{ph}</option>)}
                      </select>
                      <input type="number" min="0" step="0.25" placeholder="Hours" value={newTimeEntry.hours} onChange={e => setNewTimeEntry(p => ({ ...p, hours: e.target.value }))} style={{ flex: '0 1 70px', minWidth: 0, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 8px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                      {teamOptions.length > 0 ? (
                        <select value={newTimeEntry.person} onChange={e => setNewTimeEntry(p => ({ ...p, person: e.target.value }))} style={{ flex: '1 1 100px', minWidth: 0, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 8px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}>
                          <option value="">Who?</option>
                          {teamOptions.map(t => <option key={t.name} value={t.name}>{t.name}</option>)}
                        </select>
                      ) : (
                        <input placeholder="Who?" value={newTimeEntry.person} onChange={e => setNewTimeEntry(p => ({ ...p, person: e.target.value }))} style={{ flex: '1 1 100px', minWidth: 0, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 8px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                      )}
                      <input type="date" value={newTimeEntry.entry_date} onChange={e => setNewTimeEntry(p => ({ ...p, entry_date: e.target.value }))} style={{ flex: '1 1 130px', minWidth: 0, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 8px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                      <input placeholder="Note (optional)" value={newTimeEntry.note} onChange={e => setNewTimeEntry(p => ({ ...p, note: e.target.value }))} style={{ flex: '2 1 140px', minWidth: 0, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '7px 8px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                      <button onClick={addTimeEntry} disabled={addingTimeEntry || !newTimeEntry.hours} style={{ flexShrink: 0, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 4, background: newTimeEntry.hours ? '#C8C2BB' : 'rgba(200,194,187,0.1)', color: newTimeEntry.hours ? '#111' : 'rgba(200,194,187,0.3)', border: 'none', cursor: newTimeEntry.hours ? 'pointer' : 'not-allowed', fontFamily: 'inherit', fontWeight: 500 }}>+ Log</button>
                    </div>
                    {timeEntries.length === 0 ? (
                      <div style={{ padding: '20px 14px', textAlign: 'center', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>No time logged yet</div>
                    ) : (
                      <div style={{ background: 'rgba(200,194,187,0.02)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 6, overflow: 'hidden' }}>
                        {timeEntries.map((t, i) => (
                          <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px', borderBottom: i < timeEntries.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none' }}>
                            <span style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', width: 100, flexShrink: 0 }}>{t.phase}</span>
                            {editingTimeEntryId === t.id ? (
                              <span style={{ width: 44, flexShrink: 0, display: 'flex', alignItems: 'center' }}>
                                <input
                                  type="number" step="0.25" min="0" autoFocus value={editingTimeEntryHours}
                                  onChange={e => setEditingTimeEntryHours(e.target.value)}
                                  onKeyDown={e => { if (e.key === 'Enter') saveTimeEntryHours(t.id); if (e.key === 'Escape') setEditingTimeEntryId(null) }}
                                  onBlur={() => saveTimeEntryHours(t.id)}
                                  style={{ width: 44, background: 'rgba(200,194,187,0.08)', border: '0.5px solid rgba(200,194,187,0.25)', borderRadius: 3, padding: '3px 4px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }}
                                />
                              </span>
                            ) : (
                              <span
                                onClick={() => { setEditingTimeEntryId(t.id); setEditingTimeEntryHours(String(t.hours)) }}
                                title="Click to adjust the hours"
                                style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB', width: 44, flexShrink: 0, cursor: 'pointer' }}
                              >{t.hours}h</span>
                            )}
                            <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.5)', width: 80, flexShrink: 0 }}>{t.person || '—'}</span>
                            <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.35)', width: 110, flexShrink: 0 }}>
                              {new Date(t.entry_date + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}
                              {t.started_at && t.ended_at && (
                                <span style={{ marginLeft: 6, color: 'rgba(200,194,187,0.25)' }}>{new Date(t.started_at).toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit' })}–{new Date(t.ended_at).toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit' })}</span>
                              )}
                            </span>
                            <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.35)', flex: 1 }}>{t.note || ''}</span>
                            <button onClick={() => deleteTimeEntry(t.id)} style={{ fontSize: 14, color: 'rgba(200,194,187,0.25)', background: 'transparent', border: 'none', cursor: 'pointer', lineHeight: 1 }}>×</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })()}
              {modalTab === 'history' && (() => {
                type HistoryRow = { ts: number; type: string; label: string; actor?: string | null; dateOnly?: boolean }
                const rows: HistoryRow[] = []
                projectHistory.forEach(h => rows.push({ ts: new Date(h.created_at).getTime(), type: h.event_type, label: h.description, actor: h.actor }))
                timeEntries.forEach(t => rows.push({ ts: new Date(t.entry_date + 'T12:00:00').getTime(), type: 'time', label: `${t.hours}h logged (${t.phase})${t.note ? ' — ' + t.note : ''}`, actor: t.person, dateOnly: true }))
                projectFeedback.forEach(f => rows.push({ ts: new Date(f.created_at).getTime(), type: f.source === 'studio' ? 'note' : 'feedback', label: f.message, actor: f.source === 'studio' ? (f.assigned_to ? `Studio, for ${f.assigned_to}` : 'Studio') : (f.client_name || 'Client') }))
                // Older projects predate this log — fall back to the row's own
                // created_at/shoot_date so the timeline still has a starting
                // point instead of looking empty.
                if (!rows.some(r => r.type === 'created') && (modalProject as any).created_at) {
                  rows.push({ ts: new Date((modalProject as any).created_at).getTime(), type: 'created', label: 'Project created', actor: null })
                }
                if (modalProject.shoot_date) {
                  rows.push({ ts: new Date(modalProject.shoot_date + 'T12:00:00').getTime(), type: 'shoot', label: `Shoot date: ${new Date(modalProject.shoot_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`, actor: null, dateOnly: true })
                }
                rows.sort((a, b) => b.ts - a.ts)
                const TYPE_META: Record<string, { icon: string; color: string }> = {
                  created: { icon: '✦', color: 'rgba(100,200,130,0.9)' },
                  updated: { icon: '✎', color: 'rgba(100,150,220,0.9)' },
                  milestone: { icon: '◆', color: 'rgba(210,175,80,0.9)' },
                  shoot: { icon: '◆', color: 'rgba(210,175,80,0.9)' },
                  email: { icon: '✉', color: 'rgba(160,100,220,0.9)' },
                  time: { icon: '⏱', color: 'rgba(200,194,187,0.55)' },
                  feedback: { icon: '💬', color: 'rgba(220,120,60,0.9)' },
                  note: { icon: '📝', color: 'rgba(200,194,187,0.5)' },
                }
                return (
                  <div style={{ marginBottom: 20 }}>
                    <div style={{ height: 1, background: 'rgba(200,194,187,0.07)', margin: '4px 0 20px' }} />
                    {rows.length === 0 ? (
                      <div style={{ padding: '20px 14px', textAlign: 'center', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>No history yet</div>
                    ) : (
                      <div style={{ background: 'rgba(200,194,187,0.02)', border: '0.5px solid rgba(200,194,187,0.08)', borderRadius: 6, overflow: 'hidden' }}>
                        {rows.map((r, i) => {
                          const meta = TYPE_META[r.type] || TYPE_META.note
                          return (
                            <div key={i} style={{ display: 'flex', gap: 12, padding: '10px 14px', borderBottom: i < rows.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none' }}>
                              <span style={{ fontSize: 13, color: meta.color, width: 16, flexShrink: 0, textAlign: 'center' }}>{meta.icon}</span>
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ fontSize: 12, color: '#C8C2BB', lineHeight: 1.5 }}>{r.label}</div>
                                <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)', marginTop: 3 }}>
                                  {r.dateOnly
                                    ? new Date(r.ts).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })
                                    : new Date(r.ts).toLocaleString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
                                  {r.actor ? ` · ${r.actor}` : ''}
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })()}
              {modalTab === 'overview' && (
              <>
              {modalProject.stage === 'Completed' && (
                <div style={{ marginBottom: 16, padding: '14px 16px', background: 'rgba(100,200,130,0.04)', border: '0.5px solid rgba(100,200,130,0.15)', borderRadius: 6, display: 'flex', gap: 24, flexWrap: 'wrap' as const }}>
                  {modalProject.delivered_at && (
                    <div><div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 3 }}>Delivered</div><div style={{ fontSize: 12, color: '#C8C2BB' }}>{new Date(modalProject.delivered_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}</div></div>
                  )}
                  {modalProject.redelivered_at && (
                    <div><div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 3 }}>Redelivered</div><div style={{ fontSize: 12, color: '#C8C2BB' }}>{new Date(modalProject.redelivered_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}</div></div>
                  )}
                  <div><div style={{ fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 3 }}>Invoice</div><div style={{ fontSize: 12, color: modalProject.invoiced_at ? '#C8C2BB' : 'rgba(200,194,187,0.3)' }}>{modalProject.invoiced_at ? new Date(modalProject.invoiced_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Not yet invoiced'}</div></div>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 16, borderTop: '0.5px solid rgba(200,194,187,0.09)' }}>
                <div style={{ display: 'flex', gap: 8 }}>
                {modalProject.drive_url && (
                  <button onClick={() => deliverProject(modalProject)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(100,200,130,0.4)', color: modalProject.stage === 'Awaiting Confirmation' || modalProject.stage === 'Completed' ? 'rgba(100,200,130,0.4)' : 'rgba(100,200,130,0.9)', background: modalProject.stage === 'Awaiting Confirmation' || modalProject.stage === 'Completed' ? 'transparent' : 'rgba(100,200,130,0.08)', cursor: 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>
                    {modalProject.stage === 'Awaiting Confirmation' || modalProject.stage === 'Completed' ? 'Redeliver to client' : 'Deliver to client'}
                  </button>
                )}
                {modalProject.category === 'Property' && modalProject.address && modalProject.stage === 'Enquiry' && (
                  <button onClick={() => generateProjectBrief(modalProject)} disabled={briefLoading} style={{ position: 'relative', overflow: 'hidden', fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: `0.5px solid ${briefGenerated ? 'rgba(100,200,130,0.3)' : 'rgba(200,194,187,0.2)'}`, color: briefGenerated ? 'rgba(100,200,130,0.8)' : 'rgba(200,194,187,0.5)', background: briefGenerated ? 'rgba(100,200,130,0.06)' : 'transparent', cursor: briefLoading ? 'not-allowed' : 'pointer', fontFamily: 'inherit' }}>
                    {briefLoading && (
                      <>
                        <style>{`@keyframes fakeBriefProgress { 0% { width: 0%; } 100% { width: 92%; } }`}</style>
                        <div style={{ position: 'absolute', inset: 0, background: 'rgba(200,194,187,0.14)', animation: 'fakeBriefProgress 55s cubic-bezier(0.15,0.65,0.3,1) forwards' }} />
                      </>
                    )}
                    <span style={{ position: 'relative' }}>{briefLoading ? 'Researching...' : briefGenerated ? 'Brief saved' : 'Generate brief'}</span>
                  </button>
                )}
                {modalProject.stage === 'Awaiting Confirmation' && !modalProject.archived && (
                  <button onClick={() => markProjectCompleted(modalProject)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(100,200,130,0.4)', color: 'rgba(100,200,130,0.9)', background: 'rgba(100,200,130,0.08)', cursor: 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>Mark as completed</button>
                )}
                {modalProject.stage === 'Completed' && !modalProject.archived && !modalProject.invoice_id && (
                  <button disabled={sendingInvoice} onClick={() => sendToInvoice(modalProject)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(210,175,80,0.3)', color: 'rgba(210,175,80,0.8)', background: 'rgba(210,175,80,0.06)', cursor: sendingInvoice ? 'not-allowed' : 'pointer', fontFamily: 'inherit' }}>{sendingInvoice ? 'Sending...' : 'Send to invoice'}</button>
                )}
                {modalProject.stage === 'Completed' && !modalProject.archived && modalProject.invoice_id && (
                  <span style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(210,175,80,0.25)', color: 'rgba(210,175,80,0.7)' }}>Invoiced — Draft</span>
                )}
                {modalProject.stage === 'Completed' && !modalProject.archived && (
                  <button onClick={() => archiveProject(modalProject.id, true)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Archive</button>
                )}
                {modalProject.archived && (
                  <button onClick={() => archiveProject(modalProject.id, false)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(100,200,130,0.3)', color: 'rgba(100,200,130,0.8)', background: 'rgba(100,200,130,0.06)', cursor: 'pointer', fontFamily: 'inherit' }}>Unarchive</button>
                )}
              </div>
              </div>
              </>
              )}
            </div>
          </div>
        </div>
      )}

      </div>
    </main>
  )
}
export default function ProjectsPage() {
  return <Suspense fallback={<div style={{background:'#0E1014',minHeight:'100vh'}}/>}><ProjectsPageInner /></Suspense>
}
