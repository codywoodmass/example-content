'use client'
import React from 'react'
import StudioSidebar from './StudioSidebar'
import { useEffect, useState, useRef } from 'react'
import { supabase } from '@/lib/supabase'
import { formatTime12, localDateKey } from '@/lib/time'
import { stageLabel } from '@/lib/stages'
import { xeroAuthedFetch } from '@/lib/xeroClient'
import { notify, confirmDialog, ToastHost, ConfirmHost } from '@/lib/notify'
import { useRouter } from 'next/navigation'
import LoadingScreen from '@/components/public/LoadingScreen'
import LabeledNotes from '@/components/studio/LabeledNotes'
import { useTimeTracking, mondayOf, ensureShootTimeEntry, sweepCompletedShoots } from '@/lib/timeTracking'
import TimeTrackerBar from '@/components/studio/TimeTrackerBar'
import RingProgress from '@/components/studio/RingProgress'
import { parseLabeledNotes } from '@/lib/parseNotes'
import { logProjectFieldChanges, logProjectEvent } from '@/lib/projectHistory'

// thumbnailLink comes back on every file from the folder listing these
// components already fetch — passing it through lets /api/drive skip its
// own lookup round-trip, which was the main reason stepping through a
// photo's full preview felt slow (every "next" paid for two sequential
// fetches to Google instead of one).
const thumbSrc = (f: any, size?: number) => `/api/drive?thumb=${f.id}${size ? `&size=${size}` : ''}${f.thumbnailLink ? `&link=${encodeURIComponent(f.thumbnailLink)}` : ''}`

// Small local icon set — mirrors the client portal's line icons so the
// studio file browser reads the same way instead of falling back to emoji.
type IconProps = { size?: number; color?: string; style?: React.CSSProperties }
const ICON_BASE = { fill: 'none' as const, stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }
function IconFolder({ size = 17, color, style }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ color, ...style }} {...ICON_BASE}>
      <path d="M3 7.2A2 2 0 0 1 5 5.2h3.6l1.8 2H19a2 2 0 0 1 2 2v7.6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7.2z" />
    </svg>
  )
}
function IconDocument({ size = 17, color, style }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ color, ...style }} {...ICON_BASE}>
      <path d="M7 3h6.5L19 8.5V19a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M13.5 3v5.5H19" />
      <line x1="8.3" y1="13" x2="15.5" y2="13" />
      <line x1="8.3" y1="16.5" x2="15.5" y2="16.5" />
    </svg>
  )
}
function IconPlay({ size = 14, color, style }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ color, ...style }}>
      <polygon points="6 4 20 12 6 20" fill="currentColor" />
    </svg>
  )
}

// Folder-tile thumbnail — pulls the first video/photo found inside (one
// level deep) so folders in the grid show real content instead of a blank
// folder icon, matching the client portal's FolderTileThumb.
function StudioFolderTileThumb({ folderId }: { folderId: string }) {
  const [firstFile, setFirstFile] = React.useState<any>(null)
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    let cancelled = false
    const isMedia = (f: any) => f.mimeType?.includes('video') || f.mimeType?.includes('image')
    fetch(`/api/drive?folderId=${folderId}`)
      .then(r => r.json())
      .then(async data => {
        const files = data.files || []
        const media = files.find(isMedia)
        if (media) { if (!cancelled) { setFirstFile(media); setLoading(false) }; return }
        const subfolder = files.find((f: any) => f.mimeType === 'application/vnd.google-apps.folder')
        if (subfolder) {
          const res2 = await fetch(`/api/drive?folderId=${subfolder.id}`)
          const data2 = await res2.json()
          if (!cancelled) setFirstFile((data2.files || []).find(isMedia) || null)
        } else if (!cancelled) {
          setFirstFile(null)
        }
        if (!cancelled) setLoading(false)
      })
      .catch(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [folderId])

  const isVideo = (mime: string) => mime?.includes('video')

  if (loading) return <div style={{ width:'100%', height:'100%', display:'flex', alignItems:'center', justifyContent:'center' }}><IconFolder size={32} style={{ color:'rgba(200,194,187,0.3)' }} /></div>
  if (!firstFile) return <div style={{ width:'100%', height:'100%', display:'flex', alignItems:'center', justifyContent:'center' }}><IconFolder size={32} style={{ color:'rgba(200,194,187,0.5)' }} /></div>

  return isVideo(firstFile.mimeType) ? (
    <div style={{ width:'100%', height:'100%', position:'relative', overflow:'hidden', background:'#0a0c10', display:'flex', alignItems:'center', justifyContent:'center' }}>
      <img src={thumbSrc(firstFile)} alt="" style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover', opacity:0.6 }} onError={e=>{(e.target as HTMLImageElement).style.display='none'}} />
      <IconFolder size={26} style={{ position:'relative', color:'rgba(255,255,255,0.85)', filter:'drop-shadow(0 1px 4px rgba(0,0,0,0.6))' }} />
    </div>
  ) : (
    <div style={{ width:'100%', height:'100%', position:'relative', overflow:'hidden' }}>
      <img src={`https://lh3.googleusercontent.com/d/${firstFile.id}`} alt="" style={{ width:'100%', height:'100%', objectFit:'cover', opacity:0.6 }} onError={e=>{(e.target as HTMLImageElement).style.display='none'}} />
      <IconFolder size={26} style={{ position:'absolute', inset:0, margin:'auto', color:'rgba(255,255,255,0.85)', filter:'drop-shadow(0 1px 4px rgba(0,0,0,0.6))' }} />
    </div>
  )
}

function StudioDriveFolder({ driveUrl }: { driveUrl: string }) {
  const [files, setFiles] = React.useState<any[]>([])
  const [loading, setLoading] = React.useState(true)
  const [stack, setStack] = React.useState<{ id: string; name: string }[]>([])
  const [previewFile, setPreviewFile] = React.useState<any>(null)
  const [feedbackList, setFeedbackList] = React.useState<any[]>([])

  React.useEffect(() => {
    if (!previewFile) { setFeedbackList([]); return }
    supabase.from('video_feedback').select('*').eq('file_id', previewFile.id).order('timestamp_seconds', { ascending: true })
      .then(({ data }) => setFeedbackList(data || []))
  }, [previewFile?.id])

  function formatSeconds(seconds: number): string {
    const m = Math.floor(seconds / 60)
    const s = Math.floor(seconds % 60)
    return `${m}:${s.toString().padStart(2, '0')}`
  }

  async function resolveFeedback(id: string) {
    await supabase.from('video_feedback').update({ status: 'resolved' }).eq('id', id)
    setFeedbackList(p => p.map(f => f.id === id ? { ...f, status: 'resolved' } : f))
  }

  function loadRoot() {
    setLoading(true)
    fetch(`/api/drive?url=${encodeURIComponent(driveUrl)}`)
      .then(r => r.json())
      .then(data => { setFiles(data.files || []); setStack([]); setLoading(false) })
      .catch(() => setLoading(false))
  }

  React.useEffect(() => { loadRoot() }, [driveUrl])

  function openFolder(folder: any) {
    setLoading(true)
    fetch(`/api/drive?folderId=${folder.id}`)
      .then(r => r.json())
      .then(data => { setFiles(data.files || []); setStack(p => [...p, { id: folder.id, name: folder.name }]); setLoading(false) })
      .catch(() => setLoading(false))
  }

  function goToCrumb(index: number) {
    if (index < 0) { loadRoot(); return }
    const target = stack[index]
    setLoading(true)
    fetch(`/api/drive?folderId=${target.id}`)
      .then(r => r.json())
      .then(data => { setFiles(data.files || []); setStack(stack.slice(0, index + 1)); setLoading(false) })
      .catch(() => setLoading(false))
  }

  const isFolderMime = (mime: string) => mime === 'application/vnd.google-apps.folder'
  const isVideoMime = (mime: string) => mime?.includes('video')
  const isImageMime = (mime: string) => mime?.includes('image')

  // Lets the preview step through every file in the current folder — arrow
  // keys or the on-screen arrows — instead of having to close the modal and
  // click into the next file from the grid every time, matching the client
  // portal's file browser.
  const navigableFiles = files.filter(f => !isFolderMime(f.mimeType))
  function previewIndex() { return navigableFiles.findIndex(f => f.id === previewFile?.id) }
  function previewStep(delta: number) {
    const i = previewIndex()
    if (i === -1) return
    const next = navigableFiles[i + delta]
    if (next) setPreviewFile(next)
  }
  React.useEffect(() => {
    if (!previewFile) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'ArrowRight') previewStep(1)
      else if (e.key === 'ArrowLeft') previewStep(-1)
      else if (e.key === 'Escape') setPreviewFile(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [previewFile, files])

  // Warm the browser cache for the neighbouring photos while the current
  // one is being looked at, so clicking the arrow usually just hits cache
  // instead of waiting on a fresh fetch.
  React.useEffect(() => {
    if (!previewFile) return
    const i = previewIndex()
    ;[navigableFiles[i - 1], navigableFiles[i + 1]].forEach(f => {
      if (f && isImageMime(f.mimeType)) { const img = new Image(); img.src = thumbSrc(f, 2000) }
    })
  }, [previewFile, files])

  const breadcrumb = (
    <div style={{ display:'flex', flexWrap:'wrap' as const, alignItems:'center', gap:4, marginBottom:14, fontSize:11 }}>
      <span onClick={() => goToCrumb(-1)} style={{ cursor:'pointer', color: stack.length ? 'rgba(200,194,187,0.4)' : '#C8C2BB', textDecoration: stack.length ? 'underline' : 'none', display:'inline-flex', alignItems:'center', gap:5 }}><IconFolder size={12} /> Root</span>
      {stack.map((s, i) => (
        <span key={s.id} style={{ display:'flex', alignItems:'center', gap:4 }}>
          <span style={{ color:'rgba(200,194,187,0.25)' }}>/</span>
          <span onClick={() => goToCrumb(i)} style={{ cursor: i < stack.length - 1 ? 'pointer' : 'default', color: i < stack.length - 1 ? 'rgba(200,194,187,0.4)' : '#C8C2BB', textDecoration: i < stack.length - 1 ? 'underline' : 'none' }}>{s.name}</span>
        </span>
      ))}
    </div>
  )

  if (loading) return <div style={{ textAlign:'center', color:'rgba(200,194,187,0.3)', padding:'40px 0' }}>Loading files...</div>

  return (
    <div>
      {stack.length > 0 && breadcrumb}
      {files.length === 0 ? (
        <div style={{ textAlign:'center', color:'rgba(200,194,187,0.25)', padding:'40px 0' }}>No files found</div>
      ) : (
        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill, minmax(190px, 1fr))', gap:14 }}>
          {files.map((file: any) => {
            const isFolder = isFolderMime(file.mimeType)
            const isVideo = isVideoMime(file.mimeType)
            const isImage = isImageMime(file.mimeType)
            return (
              <div key={file.id} onClick={() => { if (isFolder) openFolder(file); else if (isVideo || isImage) setPreviewFile(file) }} style={{ background:'#1A1F28', border:'0.5px solid rgba(200,194,187,0.09)', borderRadius:7, overflow:'hidden', cursor: isFolder || isVideo || isImage ? 'pointer' : 'default' }}>
                {/* Uniform square thumbnail regardless of source orientation —
                    matches the client portal's grid so vertical and horizontal
                    media next to each other don't produce mismatched tiles. */}
                <div style={{ aspectRatio:'1/1', background:'#0E1014', position:'relative', overflow:'hidden', display:'flex', alignItems:'center', justifyContent:'center' }}>
                  {isFolder ? (
                    <StudioFolderTileThumb folderId={file.id} />
                  ) : isVideo ? (
                    <div style={{ width:'100%', height:'100%', position:'relative', overflow:'hidden', background:'#0a0c10', display:'flex', alignItems:'center', justifyContent:'center' }}>
                      <img src={thumbSrc(file)} alt="" style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover', opacity:0.75 }} onError={e=>{(e.target as HTMLImageElement).style.display='none'}} />
                      <div style={{ position:'relative', width:40, height:40, borderRadius:'50%', background:'rgba(0,0,0,0.65)', display:'flex', alignItems:'center', justifyContent:'center', border:'1.5px solid rgba(200,194,187,0.4)' }}><IconPlay size={15} style={{ marginLeft:2, color:'#C8C2BB' }} /></div>
                    </div>
                  ) : isImage ? (
                    <img src={`https://lh3.googleusercontent.com/d/${file.id}`} alt={file.name} style={{ width:'100%', height:'100%', objectFit:'cover' }} onError={e => { const t=e.target as HTMLImageElement; t.src=`https://drive.google.com/thumbnail?id=${file.id}&sz=w800`; t.onerror=()=>{t.style.display='none'} }} />
                  ) : (
                    <div style={{ width:'100%', height:'100%', display:'flex', alignItems:'center', justifyContent:'center' }}><IconDocument size={28} style={{ color:'rgba(200,194,187,0.5)' }} /></div>
                  )}
                  {!isFolder && <span style={{ position:'absolute', top:8, left:8, fontSize:9, letterSpacing:'0.12em', textTransform:'uppercase', background:'rgba(0,0,0,0.6)', color:'#C8C2BB', padding:'3px 8px', borderRadius:2 }}>{isVideo ? 'Video' : isImage ? 'Photo' : 'File'}</span>}
                  {file.videoMediaMetadata && parseInt(file.videoMediaMetadata.height) > parseInt(file.videoMediaMetadata.width) && <span style={{ position:'absolute', top:8, right:8, fontSize:9, letterSpacing:'0.12em', textTransform:'uppercase', background:'rgba(0,0,0,0.6)', color:'rgba(200,194,187,0.7)', padding:'3px 8px', borderRadius:2 }}>Vertical</span>}
                </div>
                <div style={{ padding:'10px 14px 6px' }}>
                  <div style={{ fontSize:12, fontWeight:500, color:'#C8C2BB', marginBottom:3, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ')}</div>
                  {file.size && <div style={{ fontSize:10, color:'rgba(200,194,187,0.35)' }}>{(parseInt(file.size)/1024/1024).toFixed(1)} MB</div>}
                </div>
                {isFolder ? (
                  <div style={{ fontSize:10, letterSpacing:'0.08em', textTransform:'uppercase', color:'rgba(200,194,187,0.3)', padding:'6px 14px 12px' }}>Open folder →</div>
                ) : (
                  <div style={{ display:'flex', gap:6, padding:'6px 14px 12px' }}>
                    <a href={file.webViewLink} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} style={{ fontSize:10, letterSpacing:'0.08em', textTransform:'uppercase', padding:'5px 10px', borderRadius:3, border:'0.5px solid rgba(200,194,187,0.09)', color:'rgba(200,194,187,0.4)', textDecoration:'none' }}>View</a>
                    <a href={`https://drive.google.com/uc?export=download&id=${file.id}`} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} style={{ fontSize:10, letterSpacing:'0.08em', textTransform:'uppercase', padding:'5px 10px', borderRadius:3, border:'0.5px solid rgba(200,194,187,0.09)', color:'rgba(200,194,187,0.4)', textDecoration:'none' }}>Download</a>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {previewFile && (
        <div onClick={() => setPreviewFile(null)} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.9)', zIndex:500, display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', padding:20, gap:14 }}>
          <div style={{ position:'fixed', top:20, right:20, display:'flex', gap:12, alignItems:'center', zIndex:10 }} onClick={e => e.stopPropagation()}>
            {navigableFiles.length > 1 && <span style={{ fontSize:11, color:'rgba(200,194,187,0.4)' }}>{previewIndex() + 1} / {navigableFiles.length}</span>}
          </div>
          {/* Click left/right, or use arrow keys, to step through every file in
              this folder without closing the preview each time. */}
          {previewIndex() > 0 && (
            <button onClick={e => { e.stopPropagation(); previewStep(-1) }} aria-label="Previous file" style={{ position:'fixed', left:20, top:'50%', transform:'translateY(-50%)', zIndex:10, width:44, height:44, borderRadius:'50%', background:'rgba(255,255,255,0.08)', border:'0.5px solid rgba(200,194,187,0.2)', color:'#C8C2BB', fontSize:20, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>‹</button>
          )}
          {previewIndex() < navigableFiles.length - 1 && (
            <button onClick={e => { e.stopPropagation(); previewStep(1) }} aria-label="Next file" style={{ position:'fixed', right:20, top:'50%', transform:'translateY(-50%)', zIndex:10, width:44, height:44, borderRadius:'50%', background:'rgba(255,255,255,0.08)', border:'0.5px solid rgba(200,194,187,0.2)', color:'#C8C2BB', fontSize:20, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>›</button>
          )}
          {previewFile.mimeType?.includes('video') ? (
            <div className="ec-video-row" style={{ display:'flex', gap:16, width:'96vw', height:'88vh' }} onClick={e => e.stopPropagation()}>
              <div style={{ flex:'1 1 auto', display:'flex', alignItems:'center', justifyContent:'center', minWidth:0 }}>
                <iframe src={`https://drive.google.com/file/d/${previewFile.id}/preview`} style={{ width:'100%', maxWidth:'68vw', height:'86vh', border:'none', borderRadius:6 }} allow="autoplay" allowFullScreen />
              </div>
              <div className="ec-feedback-panel" style={{ width:320, flexShrink:0, height:'86vh', background:'#14181F', border:'0.5px solid rgba(200,194,187,0.12)', borderRadius:8, display:'flex', flexDirection:'column', overflow:'hidden' }}>
                <div style={{ padding:'16px 18px', borderBottom:'0.5px solid rgba(200,194,187,0.1)' }}>
                  <div style={{ fontSize:13, fontWeight:500, color:'#fff' }}>Client feedback</div>
                </div>
                <div style={{ flex:1, overflowY:'auto', padding:'12px 18px', display:'flex', flexDirection:'column', gap:10 }}>
                  {feedbackList.length === 0 && <div style={{ fontSize:12, color:'rgba(200,194,187,0.25)' }}>No feedback yet</div>}
                  {feedbackList.map(fb => (
                    <div key={fb.id} style={{ background:'rgba(200,194,187,0.04)', border:'0.5px solid rgba(200,194,187,0.08)', borderRadius:5, padding:'8px 10px' }}>
                      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:4 }}>
                        <span style={{ fontSize:11, fontWeight:600, color:'#C8C2BB' }}>{formatSeconds(fb.timestamp_seconds)}</span>
                        <span style={{ fontSize:10, color:'rgba(200,194,187,0.35)' }}>{fb.client_name}</span>
                      </div>
                      <div style={{ fontSize:12, color:'rgba(200,194,187,0.7)', lineHeight:1.5, marginBottom:6 }}>{fb.message}</div>
                      {fb.status === 'resolved' ? (
                        <span style={{ fontSize:9, letterSpacing:'0.06em', textTransform:'uppercase', color:'rgba(100,200,130,0.8)' }}>✓ Resolved</span>
                      ) : (
                        <button onClick={() => resolveFeedback(fb.id)} style={{ fontSize:9, letterSpacing:'0.06em', textTransform:'uppercase', padding:'3px 8px', borderRadius:2, border:'0.5px solid rgba(200,194,187,0.15)', color:'rgba(200,194,187,0.5)', background:'transparent', cursor:'pointer', fontFamily:'inherit' }}>Mark resolved</button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div onClick={e => e.stopPropagation()}>
              {previewFile.mimeType?.includes('image') ? (
                <img src={thumbSrc(previewFile, 2000)} alt={previewFile.name} style={{ maxWidth:'94vw', maxHeight:'88vh', objectFit:'contain', borderRadius:6 }} />
              ) : (
                <a href={previewFile.webViewLink} target="_blank" rel="noopener noreferrer" style={{ color:'#C8C2BB', fontSize:14 }}>Open file in Google Drive</a>
              )}
            </div>
          )}
          <button onClick={() => setPreviewFile(null)} style={{ fontSize:11, letterSpacing:'0.08em', textTransform:'uppercase', padding:'8px 16px', borderRadius:3, border:'0.5px solid rgba(200,194,187,0.2)', color:'rgba(200,194,187,0.5)', background:'transparent', cursor:'pointer', fontFamily:'inherit' }}>Close</button>
        </div>
      )}
    </div>
  )
}

function StudioDriveThumb({ driveUrl }: { driveUrl: string }) {
  const [thumb, setThumb] = React.useState<any>(null)
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    const isMedia = (f: any) => f.mimeType?.includes('video') || f.mimeType?.includes('image')
    fetch(`/api/drive?url=${encodeURIComponent(driveUrl)}`)
      .then(r => r.json())
      .then(async data => {
        const files = data.files || []
        const media = files.find(isMedia)
        if (media) { setThumb(media); setLoading(false); return }
        const folder = files.find((f: any) => f.mimeType === 'application/vnd.google-apps.folder')
        if (folder) {
          const res2 = await fetch(`/api/drive?folderId=${folder.id}`)
          const data2 = await res2.json()
          setThumb((data2.files || []).find(isMedia) || null)
        } else {
          setThumb(null)
        }
        setLoading(false)
      })
      .catch(() => setLoading(false))
  }, [driveUrl])

  if (loading) return <div style={{ width:'100%', height:'100%', display:'flex', alignItems:'center', justifyContent:'center', color:'rgba(200,194,187,0.2)', fontSize:11 }}>...</div>
  if (!thumb) return <div style={{ width:'100%', height:'100%', display:'flex', alignItems:'center', justifyContent:'center', fontSize:22, opacity:0.3 }}>📁</div>

  const isVideo = thumb.mimeType?.includes('video')
  const isImage = thumb.mimeType?.includes('image')

  if (isVideo) return (
    <div style={{ width:'100%', height:'100%', position:'relative', background:'#0a0c10', display:'flex', alignItems:'center', justifyContent:'center' }}>
      <img src={thumbSrc(thumb)} alt="" style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover', opacity:0.8 }} onError={e=>{(e.target as HTMLImageElement).style.display='none'}} />
      <div style={{ position:'relative', width:32, height:32, borderRadius:'50%', background:'rgba(0,0,0,0.6)', display:'flex', alignItems:'center', justifyContent:'center', border:'1px solid rgba(200,194,187,0.3)', zIndex:1 }}><span style={{ fontSize:12, marginLeft:2, color:'#fff' }}>▶</span></div>
    </div>
  )
  if (isImage) return <img src={`https://lh3.googleusercontent.com/d/${thumb.id}`} alt="" style={{ width:'100%', height:'100%', objectFit:'cover' }} onError={e=>{(e.target as HTMLImageElement).style.display='none'}} />
  return <div style={{ width:'100%', height:'100%', display:'flex', alignItems:'center', justifyContent:'center', fontSize:22, opacity:0.4 }}>📄</div>
}

export default function StudioPortal() {
  const router = useRouter()
  const [user, setUser] = useState<any>(null)
  const [userRole, setUserRole] = useState<string | null>(null)
  const [bookings, setBookings] = useState<any[]>([])
  const [bookingCount, setBookingCount] = useState(0)
  const [changeRequests, setChangeRequests] = useState<any[]>([])
  const [changeRequestCount, setChangeRequestCount] = useState(0)
  const [videoFeedbackCount, setVideoFeedbackCount] = useState(0)
  const [videoFeedbackList, setVideoFeedbackList] = useState<any[]>([])
  const [respondingToCR, setRespondingToCR] = useState<any>(null)
  const [dashProjects, setDashProjects] = useState<any[]>([])
  const tracker = useTimeTracking()
  const [weeklyTimeTotals, setWeeklyTimeTotals] = useState<{ person: string; hours: number }[]>([])
  const [monthlyHours, setMonthlyHours] = useState<number | null>(null)
  const [teamRoster, setTeamRoster] = useState<string[]>([])

  // The full active roster, not just whoever happens to have hours logged
  // already — otherwise a teammate with nothing tracked yet this week (e.g.
  // Fin hasn't started his day) just silently disappears from the ring
  // instead of showing at 0h.
  async function loadTeamRoster() {
    const { data } = await supabase.from('team1').select('name').eq('active', true)
    setTeamRoster((data || []).map((t: any) => t.name).filter(Boolean))
  }

  async function loadWeeklyTimeTotals() {
    const mondayStr = localDateKey(mondayOf(new Date()))
    const { data } = await supabase.from('time_entries').select('person, hours').gte('entry_date', mondayStr)
    const byPerson: Record<string, number> = {}
    ;(data || []).forEach((row: any) => {
      const p = row.person || 'Unassigned'
      // row.hours comes back from PostgREST as a string for a numeric column —
      // summing with + without coercing first silently string-concatenates
      // ("0" + "1.5" + "2" -> "01.52") instead of adding, which then throws
      // once a .toFixed() call hits that non-number downstream.
      byPerson[p] = (byPerson[p] || 0) + (Number(row.hours) || 0)
    })
    setWeeklyTimeTotals(Object.entries(byPerson).map(([person, hours]) => ({ person, hours })))
  }

  async function loadMonthlyHours() {
    const now = new Date()
    const monthStart = localDateKey(new Date(now.getFullYear(), now.getMonth(), 1))
    const { data } = await supabase.from('time_entries').select('hours').gte('entry_date', monthStart)
    setMonthlyHours((data || []).reduce((s: number, r: any) => s + (Number(r.hours) || 0), 0))
  }
  const [modalProject, setModalProject] = useState<any>(null)
  const [weekOffset, setWeekOffset] = useState(0)
  const [weatherByDate, setWeatherByDate] = useState<Record<string, { akl: any; wko: any }>>({})
  const [todos, setTodos] = useState<any[]>([])
  const [newTodoText, setNewTodoText] = useState('')
  const [newTodoDate, setNewTodoDate] = useState<string>('')

  async function loadTodos() {
    if (!user?.email) return
    const { data } = await supabase.from('todos').select('*').eq('user_email', user.email).order('done', { ascending: true }).order('due_date', { ascending: true, nullsFirst: false }).order('created_at', { ascending: true })
    setTodos(data || [])
  }

  async function addTodo() {
    if (!newTodoText.trim() || !user?.email) return
    const { data, error } = await supabase.from('todos').insert([{ text: newTodoText.trim(), due_date: newTodoDate || null, user_email: user.email }]).select().single()
    if (error) { notify('Error adding task: ' + error.message, 'error'); return }
    setTodos(p => [...p, data])
    setNewTodoText('')
    setNewTodoDate('')
  }

  async function toggleTodo(id: string, done: boolean) {
    await supabase.from('todos').update({ done: !done }).eq('id', id)
    setTodos(p => p.map(t => t.id === id ? { ...t, done: !done } : t))
  }

  async function deleteTodo(id: string) {
    await supabase.from('todos').delete().eq('id', id)
    setTodos(p => p.filter(t => t.id !== id))
  }

  useEffect(() => { if (user?.email) loadTodos() }, [user?.email])
  const [deliveryModal, setDeliveryModal] = useState<any>(null)
  const [modalEditing, setModalEditing] = useState(false)
  const [modalSaving, setModalSaving] = useState(false)
  const [modalSaved, setModalSaved] = useState(false)
  const [upcomingShoots, setUpcomingShoots] = useState<any[]>([])
  const [recentDeliveries, setRecentDeliveries] = useState<any[]>([])
  const [scheduleProjects, setScheduleProjects] = useState<any[]>([])
  const [meetings, setMeetings] = useState<any[]>([])

  const [scheduleModal, setScheduleModal] = useState(false)
  const [selectedBooking, setSelectedBooking] = useState<any>(null)
  const [shootDate, setShootDate] = useState("")
  const [meetingMode, setMeetingMode] = useState(false)
  // Whether the project this confirm action creates needs a brief before
  // it's shoot-ready — if not, it skips Enquiry/awaiting-brief entirely
  // and lands straight in Pre-Production, already marked confirmed.
  const [needsBrief, setNeedsBrief] = useState(false)
  // Guards finalizeBooking's "Create project →" button against a
  // double-click/slow-network re-click creating two projects for the
  // same booking — exactly what happened in a real incident: the second
  // project ends up orphaned (no booking pointing at it) while the
  // booking's project_id races to point at whichever write finished
  // last, and later deleting the "duplicate" cancels the booking that
  // was actually the real, already-delivered one.
  const [finalizingBookingId, setFinalizingBookingId] = useState<string | null>(null)
  const [scheduleMonthOffset, setScheduleMonthOffset] = useState(0)
  const [shootTime, setShootTime] = useState("08:00")
  const [calendarView, setCalendarView] = useState(false)
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)
  const [startTime, setStartTime] = useState("07:30")
  const [endTime, setEndTime] = useState("12:00")
  const [calendarConnected, setCalendarConnected] = useState(false)
  const [creatingEvent, setCreatingEvent] = useState(false)
  const [confirmingBooking, setConfirmingBooking] = useState(false)
  const [eventLink, setEventLink] = useState("")
  const [showConnectPrompt, setShowConnectPrompt] = useState(false)
  const [showDailyDigest, setShowDailyDigest] = useState(false)
  const [digestShoots, setDigestShoots] = useState<any[]>([])
  const [digestDeliveries, setDigestDeliveries] = useState<any[]>([])
  const [digestTodos, setDigestTodos] = useState<any[]>([])
  const [digestRequestsCount, setDigestRequestsCount] = useState(0)

  // Date/time negotiation — propose a slot to the client against a real
  // Google Calendar week view, rather than confirming directly.
  const [proposeModal, setProposeModal] = useState(false)
  const [proposeBooking, setProposeBooking] = useState<any>(null)
  const [proposeWeekOffset, setProposeWeekOffset] = useState(0)
  const [proposeDate, setProposeDate] = useState("")
  const [proposeStart, setProposeStart] = useState("07:30")
  const [proposeEnd, setProposeEnd] = useState("12:00")
  const [weekBusy, setWeekBusy] = useState<Record<string, { start: string; end: string; title?: string }[]>>({})
  const [loadingWeekBusy, setLoadingWeekBusy] = useState(false)
  const [proposingDate, setProposingDate] = useState(false)


  const [loading, setLoading] = useState(true)
  const [activeView, setActiveView] = useState(() => {
    if (typeof window !== 'undefined') {
      const hash = window.location.hash.replace('#', '')
      return hash || 'dashboard'
    }
    return 'dashboard'
  })

  useEffect(() => {
    const hash = window.location.hash.replace('#', '')
    if (hash) setActiveView(hash)
  }, [])

  const [xeroStatus, setXeroStatus] = useState<{ connected: boolean; tenantName?: string; staleConnection?: boolean } | null>(null)
  const [pnl, setPnl] = useState<any>(null)
  const [pnlLoading, setPnlLoading] = useState(false)
  const [pnlMonths, setPnlMonths] = useState(6)
  const [gst, setGst] = useState<any>(null)
  const [gstLoading, setGstLoading] = useState(false)
  const [cashflow, setCashflow] = useState<any>(null)
  const [cashflowLoading, setCashflowLoading] = useState(false)
  const [weeklyTarget, setWeeklyTarget] = useState<number | null>(null)
  const [weeklyTargetDraft, setWeeklyTargetDraft] = useState('')
  const [editingTarget, setEditingTarget] = useState(false)
  const [savingTarget, setSavingTarget] = useState(false)
  const [expensesExpanded, setExpensesExpanded] = useState(false)
  const [draftInvoicesExpanded, setDraftInvoicesExpanded] = useState(false)
  const [outstandingInvoicesExpanded, setOutstandingInvoicesExpanded] = useState(false)

  async function loadXeroStatus() {
    const res = await xeroAuthedFetch('/api/xero/status')
    const data = await res.json()
    setXeroStatus(data)
  }

  // `silent` skips the loading flag — used by the 60s auto-refresh so the
  // panel just swaps in new numbers instead of flashing back to the
  // "Loading from Xero..." placeholder every minute.
  async function loadPnl(months = pnlMonths, silent = false) {
    if (!silent) setPnlLoading(true)
    try {
      const res = await xeroAuthedFetch('/api/xero/pnl?months=' + months)
      const data = await res.json()
      setPnl(data)
    } finally {
      if (!silent) setPnlLoading(false)
    }
  }

  async function loadGst(silent = false) {
    if (!silent) setGstLoading(true)
    try {
      const res = await xeroAuthedFetch('/api/xero/gst')
      const data = await res.json()
      setGst(data)
    } finally {
      if (!silent) setGstLoading(false)
    }
  }

  async function loadCashflow(silent = false) {
    if (!silent) setCashflowLoading(true)
    try {
      const res = await xeroAuthedFetch('/api/xero/cashflow')
      const data = await res.json()
      setCashflow(data)
    } finally {
      if (!silent) setCashflowLoading(false)
    }
  }

  async function loadWeeklyTarget() {
    const { data } = await supabase.from('studio_settings').select('value').eq('key', 'revenue_target_weekly').maybeSingle()
    if (data?.value != null) setWeeklyTarget(Number(data.value))
  }

  async function saveWeeklyTarget() {
    const n = parseFloat(weeklyTargetDraft)
    if (!Number.isFinite(n) || n < 0) { notify('Enter a valid weekly target', 'error'); return }
    setSavingTarget(true)
    try {
      const { error } = await supabase.from('studio_settings').upsert({ key: 'revenue_target_weekly', value: n, updated_at: new Date().toISOString() })
      if (error) { notify('Error saving target: ' + error.message, 'error'); return }
      setWeeklyTarget(n)
      setEditingTarget(false)
    } finally {
      setSavingTarget(false)
    }
  }

  async function connectXero(scopeOverride?: string) {
    const qs = scopeOverride ? '?scope=' + encodeURIComponent(scopeOverride) : ''
    const res = await xeroAuthedFetch('/api/xero/connect' + qs)
    const data = await res.json()
    if (data.url) window.location.href = data.url
    else notify('Xero connect error: ' + (data.error || 'unknown'), 'error')
  }

  async function disconnectXero() {
    if (!(await confirmDialog('Disconnect Xero from the studio portal?'))) return
    await xeroAuthedFetch('/api/xero/disconnect', { method: 'POST' })
    setXeroStatus({ connected: false })
    setPnl(null)
  }

  // Lets the studio user pick directly which organisation (under the same
  // Xero login) this app talks to, rather than relying on the OAuth
  // callback's best-effort guess — the one case that guess can't fix on its
  // own is exactly the one this is for: invoices landing in an org other
  // than the one being checked.
  const [xeroOrgs, setXeroOrgs] = useState<{ tenantId: string; tenantName: string }[] | null>(null)
  const [xeroOrgsOpen, setXeroOrgsOpen] = useState(false)
  const [switchingOrg, setSwitchingOrg] = useState(false)

  async function loadXeroOrgs() {
    const res = await xeroAuthedFetch('/api/xero/organisations')
    const data = await res.json()
    if (!res.ok) { notify('Could not list Xero organisations: ' + (data.error || 'unknown'), 'error'); return }
    setXeroOrgs(data.organisations || [])
    setXeroOrgsOpen(true)
  }

  async function selectXeroOrg(tenantId: string) {
    setSwitchingOrg(true)
    try {
      const res = await xeroAuthedFetch('/api/xero/select-org', { method: 'POST', body: JSON.stringify({ tenantId }) })
      const data = await res.json()
      if (!res.ok) { notify('Could not switch organisation: ' + (data.error || 'unknown'), 'error'); return }
      notify(`Now using — ${data.tenantName}`, 'success')
      setXeroOrgsOpen(false)
      await loadXeroStatus()
      await loadPnl(pnlMonths)
      await loadGst()
      await loadCashflow()
    } finally {
      setSwitchingOrg(false)
    }
  }

  useEffect(() => { if (activeView === 'finance' && userRole === 'studio') loadXeroStatus() }, [activeView, userRole])

  // Week-ahead forecast for Auckland and Waikato (Hamilton), shown on the
  // studio dashboard's weekly schedule so a gap in the day can be checked
  // against the weather before booking another shoot into it. Open-Meteo
  // needs no API key and supports comma-separated coordinates, returning
  // one forecast object per location in a single request.
  useEffect(() => {
    if (activeView !== 'dashboard') return
    const today = new Date(); today.setHours(0, 0, 0, 0)
    const dow = today.getDay() === 0 ? 6 : today.getDay() - 1
    const monday = new Date(today); monday.setDate(today.getDate() - dow + weekOffset * 7)
    const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6)
    const startStr = localDateKey(monday)
    const endStr = localDateKey(sunday)
    const AUCKLAND = { lat: -36.8485, lon: 174.7633 }
    const WAIKATO = { lat: -37.7870, lon: 175.2793 } // Hamilton, as a representative point for the region
    // Explicitly requests the ECMWF IFS 0.25° model rather than Open-Meteo's
    // "best_match" auto-selection — ECMWF is the more accurate global model
    // for NZ specifically (no dedicated high-res regional model exists here,
    // unlike e.g. the US/Europe), and best_match's blend can fall back to
    // the less accurate GFS.
    fetch(`https://api.open-meteo.com/v1/forecast?latitude=${AUCKLAND.lat},${WAIKATO.lat}&longitude=${AUCKLAND.lon},${WAIKATO.lon}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,windspeed_10m_max,weathercode&timezone=Pacific/Auckland&models=ecmwf_ifs025&start_date=${startStr}&end_date=${endStr}`)
      .then(r => r.json())
      .then(data => {
        const [akl, wko] = Array.isArray(data) ? data : [data, null]
        if (!akl?.daily?.time) return
        const pick = (loc: any, i: number) => loc ? { max: loc.daily.temperature_2m_max[i], min: loc.daily.temperature_2m_min[i], rain: loc.daily.precipitation_probability_max[i], rainMm: loc.daily.precipitation_sum[i], wind: loc.daily.windspeed_10m_max[i], code: loc.daily.weathercode[i] } : null
        const byDate: Record<string, { akl: any; wko: any }> = {}
        akl.daily.time.forEach((d: string, i: number) => {
          byDate[d] = { akl: pick(akl, i), wko: pick(wko, i) }
        })
        setWeatherByDate(byDate)
      })
      .catch(() => {})
  }, [activeView, weekOffset])
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('xero') === 'error') {
      notify('Xero connection failed' + (params.get('detail') ? ': ' + params.get('detail') : ''), 'error')
      window.history.replaceState({}, '', window.location.pathname + window.location.hash)
    } else if (params.get('xero') === 'connected') {
      window.history.replaceState({}, '', window.location.pathname + window.location.hash)
    }
  }, [])
  // pnl/gst/cashflow each hit a separate serverless function on Xero's side,
  // so a per-request concurrency cap inside one of them does nothing to stop
  // it overlapping with the Xero calls another one is making at the very same
  // moment — which is exactly what firing all three as independent effects
  // did, still bursting past Xero's 5-concurrent-request limit as three
  // separate bursts landing together. Running them one after another instead
  // of in parallel means only one route's calls are ever in flight at a time.
  useEffect(() => {
    if (activeView !== 'finance' || !xeroStatus?.connected) return
    ;(async () => { await loadPnl(pnlMonths); await loadGst(); await loadCashflow() })()
  }, [activeView, xeroStatus?.connected, pnlMonths])
  // Keeps the Finance tab reasonably live instead of only ever reflecting
  // whatever Xero looked like the moment the tab was opened — only runs
  // while actually on that tab and connected, so it doesn't burn API calls
  // in the background on other views.
  useEffect(() => {
    if (activeView !== 'finance' || !xeroStatus?.connected) return
    const id = setInterval(async () => {
      await loadPnl(pnlMonths, true)
      await loadGst(true)
      await loadCashflow(true)
    }, 60000)
    return () => clearInterval(id)
  }, [activeView, xeroStatus?.connected, pnlMonths])
  useEffect(() => { if (activeView === 'finance' && userRole === 'studio') loadWeeklyTarget() }, [activeView, userRole])
  useEffect(() => { if (activeView === 'finance' && userRole === 'studio') loadMonthlyHours() }, [activeView, userRole])
  useEffect(() => {
    loadWeeklyTimeTotals()
    loadTeamRoster()
    const id = setInterval(loadWeeklyTimeTotals, 60000)
    return () => clearInterval(id)
  }, [])

  const [briefData, setBriefData] = useState<Record<number, any>>({})
  const [briefLoading, setBriefLoading] = useState<Record<number, boolean>>({})


  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) { router.push('/login'); return }
      const { data: profile } = await supabase.from('profiles').select('role').eq('id', session.user.id).maybeSingle()
      if (profile?.role !== 'studio' && profile?.role !== 'editor') { router.push('/portal/client'); return }
      setUserRole(profile.role)
      setUser(session.user)
      setLoading(false)
      loadBookings(session.user.email, profile.role)
      checkGoogleStatus()
    })

    // Background token refresh can silently fail if the tab sits idle for a
    // while (browsers throttle timers in hidden tabs) — the old token then
    // stays cached and every request quietly fails with no error shown. Revalidate
    // whenever the tab regains focus/visibility so a dead session bounces to login
    // instead of leaving the page looking broken/empty.
    async function revalidateSession() {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) router.push('/login')
    }
    function onVisible() { if (document.visibilityState === 'visible') revalidateSession() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', revalidateSession)
    const { data: authListener } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') router.push('/login')
    })

    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', revalidateSession)
      authListener.subscription.unsubscribe()
    }
  }, [router])

  async function checkGoogleStatus() {
    try {
      const res = await fetch('/api/calendar?action=status')
      const data = await res.json()
      setCalendarConnected(!!data.connected)
      if (!data.connected && !sessionStorage.getItem('google_connect_prompted')) {
        sessionStorage.setItem('google_connect_prompted', '1')
        setShowConnectPrompt(true)
      }
    } catch (e) { console.error(e) }
  }
  const STAGE_PROGRESS: Record<string, number> = {
    'Enquiry': 0, 'Pre-Production': 10, 'Shooting': 35, 'Post-Production': 65, 'Revisions': 85, 'Awaiting Confirmation': 95, 'Completed': 100,
  }

  async function saveModalProject() {
    if (!modalProject) return
    setModalSaving(true)
    const before = dashProjects.find(p => p.id === modalProject.id)
    const { error } = await supabase.from('projects1').update({
      title: modalProject.title, client: modalProject.client, email: modalProject.email,
      category: modalProject.category, address: modalProject.address, stage: modalProject.stage,
      shoot_date: modalProject.shoot_date || null, draft_due: modalProject.draft_due || null,
      delivery_due: modalProject.delivery_due || null, drive_url: modalProject.drive_url,
      progress: modalProject.progress,
    }).eq('id', modalProject.id)
    if (!error) {
      await logProjectFieldChanges(modalProject.id, before, modalProject, user?.email || null)
      setDashProjects(p => p.map(proj => proj.id === modalProject.id ? { ...proj, ...modalProject } : proj))
      setModalSaved(true)
      setModalEditing(false)
      setTimeout(() => setModalSaved(false), 2000)
      // This quick-edit modal doesn't expose shoot_window_start/end (date
      // only), but a changed shoot_date still has to reach the existing
      // Google Calendar event — otherwise the date change saves here while
      // the old event just sits on the calendar at its old date, looking
      // like a leftover duplicate booking. Patches the same event (by
      // calendar_event_id) rather than creating a new one, same as every
      // other shoot-date edit path.
      if (modalProject.shoot_date && modalProject.shoot_window_start && modalProject.shoot_window_end) {
        try {
          const res = await fetch('/api/calendar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: `Example Content — ${modalProject.title || modalProject.address || 'Shoot'}`,
              date: modalProject.shoot_date,
              startTime: modalProject.shoot_window_start,
              endTime: modalProject.shoot_window_end,
              clientEmail: modalProject.email,
              location: modalProject.address || '',
              description: `Confirmed shoot for ${modalProject.client || modalProject.email}${modalProject.deliverables ? '\n' + modalProject.deliverables : ''}`,
              eventId: modalProject.calendar_event_id || undefined,
              projectId: modalProject.id,
            }),
          })
          const calData = await res.json()
          if (calData.success && calData.eventId && calData.eventId !== modalProject.calendar_event_id) {
            setDashProjects(p => p.map(proj => proj.id === modalProject.id ? { ...proj, calendar_event_id: calData.eventId } : proj))
          } else if (!calData.success && calData.error !== 'Not authenticated') {
            notify('Saved, but the calendar event failed to update: ' + calData.error, 'error')
          }
        } catch (e) {
          console.error('Calendar sync error:', e)
        }
      }
    }
    setModalSaving(false)
  }

  async function loadBookings(digestUserEmail?: string, digestRole?: string) {
    const [{ data, error }, { data: projects }, { data: crs }, { data: vf }, { data: mtgs }] = await Promise.all([
      supabase.from('bookings1').select('*').in('status', ['pending', 'date_proposed', 'alt_requested', 'meeting_booked', 'meeting_alt_requested', 'confirmed']).order('created_at', { ascending: false }),
      supabase.from('projects1').select('*').order('created_at', { ascending: false }),
      supabase.from('change_requests').select('*').eq('status', 'pending').order('created_at', { ascending: false }),
      supabase.from('video_feedback').select('*').eq('status', 'pending').order('created_at', { ascending: false }),
      supabase.from('meetings1').select('*').order('date', { ascending: true }),
    ])
    if (mtgs) setMeetings(mtgs)
    if (!error && data) {
      // A 'confirmed' booking that already has a project is done — only surface
      // ones still waiting on some studio action.
      const actionable = data.filter((b: any) => b.status !== 'confirmed' || !b.project_id)
      setBookings(actionable)
      setBookingCount(actionable.length)
    }
    if (crs) { setChangeRequests(crs); setChangeRequestCount(crs.length) }
    // Excludes studio-logged internal feedback (assigned-to-a-teammate notes
    // typed in from an email) — this widget is specifically client-submitted
    // revision requests, and internal notes have their own panel on the
    // project itself instead.
    if (vf) { const clientVf = vf.filter((f: any) => f.source !== 'studio'); setVideoFeedbackCount(clientVf.length); setVideoFeedbackList(clientVf) }
    if (projects) {
      // No cron job in this app — a completed shoot only gets its hours
      // logged once some studio page happens to load, so the dashboard
      // (the page checked in on most) doubles as that trigger.
      sweepCompletedShoots(projects).then(logged => { if (logged) loadWeeklyTimeTotals() })
      const now = new Date()
      const in14 = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000)
      setDashProjects(projects.filter((p: any) => !p.archived))
      setUpcomingShoots(projects.filter((p: any) => {
        if (!p.shoot_date) return false
        const d = new Date(p.shoot_date)
        return d >= now && d <= in14
      }).sort((a: any, b: any) => new Date(a.shoot_date).getTime() - new Date(b.shoot_date).getTime()))
      // Any non-archived project with a linked folder counts — not just ones
      // the studio has manually advanced to a late pipeline stage, since
      // content can land in Drive well before that (and the point of this
      // widget is to surface it the moment it does). Every project now gets
      // an auto-created Drive folder on creation though, so most candidates
      // here are empty at first — don't show anything until the activity
      // check below confirms which folders actually have content in them.
      const deliveryCandidates = projects.filter((p: any) => p.drive_url && !p.archived)
      loadRecentDeliveriesActivity(deliveryCandidates)
      setScheduleProjects(projects.filter((p: any) => !p.archived))

      // Once-a-day "what's coming up" popup, gated per signed-in user so Fin
      // and Cody each get their own prompt rather than one dismissing it for both.
      if (digestUserEmail) {
        const today = localDateKey(new Date())
        const seenKey = `daily_digest_seen_${digestUserEmail}_${today}`
        if (!localStorage.getItem(seenKey)) {
          const in7 = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)
          const shoots = projects.filter((p: any) => !p.archived && p.shoot_date && new Date(p.shoot_date) >= now && new Date(p.shoot_date) <= in7)
            .sort((a: any, b: any) => new Date(a.shoot_date).getTime() - new Date(b.shoot_date).getTime())
          const deliveries = projects.filter((p: any) => !p.archived && p.delivery_due && p.stage !== 'Awaiting Confirmation' && p.stage !== 'Completed' && new Date(p.delivery_due) >= now && new Date(p.delivery_due) <= in7)
            .sort((a: any, b: any) => new Date(a.delivery_due).getTime() - new Date(b.delivery_due).getTime())
          const { data: todaysTodos } = await supabase.from('todos').select('*').eq('user_email', digestUserEmail).eq('due_date', today).eq('done', false)
          const actionableCount = (data || []).filter((b: any) => b.status !== 'confirmed' || !b.project_id).length
          const requestsCount = digestRole === 'studio' ? actionableCount + (crs?.length || 0) : 0
          if (shoots.length > 0 || deliveries.length > 0 || (vf && vf.length > 0) || (todaysTodos && todaysTodos.length > 0) || requestsCount > 0) {
            setDigestShoots(shoots)
            setDigestDeliveries(deliveries)
            setDigestTodos(todaysTodos || [])
            setDigestRequestsCount(requestsCount)
            setShowDailyDigest(true)
          }
          localStorage.setItem(seenKey, '1')
        }
      }
    }
  }

  // Checks each delivery candidate's actual Drive folder for when content was
  // last added (createdTime, not modifiedTime — a straight re-upload bumps
  // modifiedTime on edit, but a client's folder is almost always just having
  // new files dropped in), falling back one level into a subfolder the same
  // way StudioDriveThumb does when a folder holds only a subfolder and no
  // files directly. Folders with nothing in them yet (e.g. the empty folder
  // auto-created the moment a project is made) are dropped entirely rather
  // than just sorted last, so this only ever shows projects content has
  // actually landed in.
  async function loadRecentDeliveriesActivity(candidates: any[]) {
    const withActivity = await Promise.all(candidates.map(async (p: any) => {
      try {
        const res = await fetch(`/api/drive?url=${encodeURIComponent(p.drive_url)}`)
        const data = await res.json()
        let files = data.files || []
        if (files.length > 0 && files.every((f: any) => f.mimeType === 'application/vnd.google-apps.folder')) {
          const res2 = await fetch(`/api/drive?folderId=${files[0].id}`)
          const data2 = await res2.json()
          files = data2.files || []
        }
        const latest = files.reduce((max: string, f: any) => (f.createdTime && f.createdTime > max) ? f.createdTime : max, '')
        return { ...p, _driveActivity: latest }
      } catch (e) {
        return { ...p, _driveActivity: '' }
      }
    }))
    // Cut off at 30 days so this only ever shows deliveries that are
    // actually recent, even if that's fewer than 20.
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const withContent = withActivity.filter(p => p._driveActivity && p._driveActivity >= cutoff)
    withContent.sort((a, b) => (b._driveActivity || '').localeCompare(a._driveActivity || ''))
    setRecentDeliveries(withContent.slice(0, 20))
  }

  // Any project without a Drive folder yet — created from the client's own
  // browser via a booking (confirmProposedTime -> /api/confirm-booking-time),
  // accepted from a quote, converted from a brief, or added manually — only
  // the studio's browser carries the Google OAuth cookies needed to create
  // one. Backfill it automatically as soon as the studio dashboard loads, so
  // the folder (and its url on the project) always exists without anyone
  // having to remember to click the manual "+ Create folder" button.
  const attemptedDriveFolders = useRef<Set<string>>(new Set())
  useEffect(() => {
    const candidates = dashProjects.filter((p: any) => !p.drive_url && !attemptedDriveFolders.current.has(p.id))
    if (candidates.length === 0) return
    candidates.forEach((p: any) => attemptedDriveFolders.current.add(p.id))
    ;(async () => {
      for (const p of candidates) {
        try {
          const res = await fetch('/api/drive/folder', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ category: p.category, client: p.client, projectTitle: p.title }),
          })
          const data = await res.json()
          if (data.url) {
            await supabase.from('projects1').update({ drive_url: data.url }).eq('id', p.id)
            setDashProjects(prev => prev.map(pr => pr.id === p.id ? { ...pr, drive_url: data.url } : pr))
          }
        } catch (e) { console.error('Auto drive folder creation error:', e) }
      }
    })()
  }, [dashProjects])

  async function resolveDashboardFeedback(id: string) {
    await supabase.from('video_feedback').update({ status: 'resolved' }).eq('id', id)
    setVideoFeedbackList(p => p.filter(f => f.id !== id))
    setVideoFeedbackCount(c => Math.max(0, c - 1))
  }

  async function resolveDashboardFeedbackGroup(ids: string[]) {
    const first = videoFeedbackList.find(f => ids.includes(f.id))
    await supabase.from('video_feedback').update({ status: 'resolved' }).in('id', ids)
    setVideoFeedbackList(p => p.filter(f => !ids.includes(f.id)))
    setVideoFeedbackCount(c => Math.max(0, c - ids.length))
    if (first?.client_email) {
      const project = dashProjects.find((p: any) => p.id === first.project_id)
      await supabase.from('notifications').insert([{
        user_email: first.client_email,
        type: 'feedback_resolved',
        title: 'Your content has been updated',
        message: `The change you asked for${first.file_name ? ' on "' + first.file_name + '"' : ''} has been made.`,
        project_id: first.project_id,
        read: false,
      }])
      try {
        await fetch('/api/notify-feedback-resolved', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientEmail: first.client_email,
            clientName: first.client_name,
            projectTitle: project?.title,
            fileName: first.file_name,
          }),
        })
      } catch (e) { console.error('Feedback-resolved notify error:', e) }
    }
  }

  // Lets the studio acknowledge a change request from this dashboard view
  // directly, without needing to open the project — same reply/notify/email
  // behaviour as the project page's feedback panel, stored on every row in
  // the batch so it shows against all of them.
  const [dashFeedbackReplyDrafts, setDashFeedbackReplyDrafts] = useState<Record<string, string>>({})
  const [sendingDashFeedbackReply, setSendingDashFeedbackReply] = useState<string | null>(null)
  async function replyToDashboardFeedbackGroup(ids: string[], groupKey: string) {
    const text = (dashFeedbackReplyDrafts[groupKey] || '').trim()
    if (!text) return
    setSendingDashFeedbackReply(groupKey)
    const replied_at = new Date().toISOString()
    const { error } = await supabase.from('video_feedback').update({ reply: text, replied_at }).in('id', ids)
    if (error) { notify('Could not save reply: ' + error.message, 'error'); setSendingDashFeedbackReply(null); return }
    const first = videoFeedbackList.find(f => ids.includes(f.id))
    setVideoFeedbackList(p => p.map(f => ids.includes(f.id) ? { ...f, reply: text, replied_at } : f))
    if (first?.client_email) {
      const project = dashProjects.find((p: any) => p.id === first.project_id)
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
            projectTitle: project?.title,
            fileName: first.file_name,
            reply: text,
          }),
        })
      } catch (e) { console.error('Feedback-reply notify error:', e) }
    }
    setDashFeedbackReplyDrafts(p => ({ ...p, [groupKey]: '' }))
    setSendingDashFeedbackReply(null)
  }

  async function connectGoogleCalendar() {
    setShowConnectPrompt(false)
    const res = await fetch('/api/calendar?action=auth_url')
    const { url } = await res.json()
    window.open(url, '_blank', 'width=500,height=600')
    function onFocus() {
      window.removeEventListener('focus', onFocus)
      checkGoogleStatus()
    }
    window.addEventListener('focus', onFocus)
  }

  async function createCalendarEvent(booking: any) {
    setCreatingEvent(true)
    try {
      const res = await fetch('/api/calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Example Content — ${booking.address || booking.shoot_package || 'Shoot'}`,
          date: shootDate,
          startTime,
          endTime,
          clientEmail: booking.client_email,
          location: booking.address || '',
          description: `Booking confirmed for ${booking.client_name || booking.client_email}\nPackage: ${booking.shoot_package}\nDeliverables: ${booking.deliverables}\nNotes: ${booking.notes || ''}`,
        }),
      })
      const data = await res.json()
      if (data.success) {
        setEventLink(data.eventLink)
        const proj = await confirmBooking(booking, { eventId: data.eventId, eventLink: data.eventLink })
        setTimeout(() => {
          setScheduleModal(false)
          setEventLink('')
          if (proj?.id) router.push('/portal/studio/projects/' + proj.id)
        }, 1500)
      } else if (data.error === 'Not authenticated') {
        notify('Please connect your Google Calendar first', 'error')
        connectGoogleCalendar()
      } else {
        notify('Calendar error: ' + data.error, 'error')
      }
    } catch (e) {
      console.error(e)
    }
    setCreatingEvent(false)
  }

  async function createMeetingEvent(booking: any) {
    setCreatingEvent(true)
    try {
      const res = await fetch('/api/calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Example Content — Discovery call: ${booking.client_name || booking.address || booking.shoot_package || 'New enquiry'}`,
          date: shootDate,
          startTime,
          endTime,
          clientEmail: booking.client_email,
          location: booking.address || '',
          description: `Scoping meeting for ${booking.client_name || booking.client_email}\nProject type: ${booking.shoot_package}\nDeliverables: ${booking.deliverables}\nNotes: ${booking.notes || ''}`,
        }),
      })
      const data = await res.json()
      if (data.success) {
        setEventLink(data.eventLink)
        await bookMeeting(booking)
        setTimeout(() => {
          setScheduleModal(false)
          setEventLink('')
          setMeetingMode(false)
        }, 1500)
      } else if (data.error === 'Not authenticated') {
        notify('Please connect your Google Calendar first', 'error')
        connectGoogleCalendar()
      } else {
        notify('Calendar error: ' + data.error, 'error')
      }
    } catch (e) {
      console.error(e)
    }
    setCreatingEvent(false)
  }

  // A commercial booking's rich brief fields (project description, key
  // message, overall goal, talent, deliverables) only ever land in the
  // booking's single labeled-paragraph `notes` blob (see src/lib/parseNotes.ts)
  // — there's no separate column per field. Rather than leave the project's
  // Brief tab at its fully-blank default template, this parses that same
  // blob back into its labeled segments and pre-fills a matching document,
  // so the studio isn't retyping what the client already gave us.
  function commercialBriefFromBooking(title: string, notes: string): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const segments = parseLabeledNotes(notes)
    const find = (label: string) => segments.find(s => s.label?.toLowerCase() === label.toLowerCase())?.body || ''
    const para = (heading: string, value: string, hint: string) =>
      `<h2>${heading}</h2><p${value ? '' : ` data-placeholder="${esc(hint)}"`}>${esc(value)}</p><hr/>`
    const deliverableLines = find('Deliverables').split('\n').map(l => l.replace(/^[-•]\s*/, '').trim()).filter(Boolean)
    const list = (heading: string, items: string[], hint: string) =>
      `<h2>${heading}</h2><ul>${items.length ? items.map(i => `<li>${esc(i)}</li>`).join('') : `<li data-placeholder="${esc(hint)}"></li>`}</ul><hr/>`
    const leftovers = ['Estimated duration', 'Budget range', 'References'].map(l => { const v = find(l); return v ? `${l}: ${v}` : '' }).filter(Boolean)
    if (segments.some(s => !s.label && /preferred date is flexible/i.test(s.body))) leftovers.push('Preferred date is flexible')

    return (
      `<h1>${esc(title)}</h1>` +
      para('Project Overview', find('Project description'), "What's the story behind this shoot, and what outcome are we aiming for?") +
      `<h2>Creative Direction</h2><p data-placeholder="Describe the visual style, mood, pacing and tone we’re going for..."></p><hr/>` +
      list('Key Messages', find('Key message') ? [find('Key message')] : [], "What's the single most important thing viewers should take away?") +
      para('Overall Goal for the Project', find('Overall goal for the project'), 'Who is this content for, and what do they care about?') +
      `<h2>Audio / Music</h2><p data-placeholder="Voiceover, music style or reference tracks, or silence?"></p><hr/>` +
      list('Deliverables', deliverableLines, 'List each deliverable with its format and length...') +
      para('Talent / On-Camera', find('Talent / interviews'), 'Who, if anyone, is on camera — interviews, presenters, staff?') +
      `<h2>Additional Notes</h2><p>${esc(leftovers.join(' · '))}</p>`
    )
  }

  // Shared by confirmBooking and bookMeeting — creates the project, Drive folder and
  // deliverables checklist from a pending booking. shootDateForProject is only set when
  // an actual shoot date is being locked in (not for a discovery/scoping meeting).
  // needsBrief decides where a newly-confirmed booking lands: projects
  // used to always start at 'Enquiry' regardless, which meant a booking
  // that had already been through the full client-request -> studio-
  // confirm cycle still needed a *second*, separate "Mark confirmed"
  // click on the project itself before it counted as real work — easy
  // to forget, and confusing to see a just-confirmed booking still
  // sitting under Enquiries. A project only needs that extra Enquiry/
  // awaiting-brief stop if it genuinely needs a brief first; otherwise
  // it goes straight to Pre-Production, already marked confirmed.
  async function createProjectFromBooking(booking: any, shootDateForProject: string | null, extraNotes: string, shootStartTime?: string | null, shootEndTime?: string | null, needsBrief: boolean = false) {
    const confirmed_at = new Date().toISOString()
    const isCommercial = booking.category !== 'property'
    // A commercial booking's actual project title only ever lands in the
    // notes blob ("Project title: ..."), not a column — shoot_package is
    // the project *type* for these (e.g. "Brand / commercial video"), so
    // using it as the title fell back to a generic category label instead
    // of what the client actually called their project.
    const commercialTitle = isCommercial ? parseLabeledNotes(booking.notes).find(s => s.label?.toLowerCase() === 'project title')?.body : null
    // Property bookings: lead with the agent's name, then just the street
    // address — Google Places' full string ("21 Saint Andrews Terrace, St
    // Andrews, Hamilton 3200, New Zealand") repeats the suburb/city/postcode
    // right below the title anyway (see the Property address field), so the
    // title itself only needs the street line.
    const streetAddress = booking.address ? booking.address.split(',')[0].trim() : ''
    const propertyTitle = booking.client_name ? [booking.client_name, streetAddress].filter(Boolean).join(' — ') : streetAddress
    const title = isCommercial ? (commercialTitle || booking.address || booking.shoot_package || 'New project') : (propertyTitle || booking.shoot_package || 'New project')
    // A twilight shoot request (property bookings only) travels in the
    // booking's notes as a single machine-parseable line — see the client
    // booking form, which auto-computes the actual sunset-relative time —
    // since bookings1 has no dedicated column for it. Lands here as an
    // additional shoot date on the new project so it gets its own Google
    // Calendar event below, the same as any other extra shoot date.
    const twilightMatch = /Twilight shoot requested: (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})-(\d{2}:\d{2})/.exec(booking.notes || '')
    const twilightShootDate = twilightMatch ? { id: 'twilight-' + Date.now(), date: twilightMatch[1], start_time: twilightMatch[2], end_time: twilightMatch[3], notes: 'Twilight shoot' } : null
    const { data, error: projectError } = await supabase.from('projects1').insert([{
      title,
      client: booking.client_name || booking.client_email || '',
      contact: booking.client_name || "",
      email: booking.client_email || '',
      category: booking.category === 'property' ? 'Property' : 'Commercial',
      // Carries through so later project-level client emails (content
      // delivered, etc.) can go to whoever actually made this booking
      // rather than always the main account holder.
      created_by_email: booking.created_by_email || null,
      address: booking.address || '',
      stage: needsBrief ? 'Enquiry' : 'Pre-Production',
      shoot_date: shootDateForProject,
      shoot_window_start: shootDateForProject ? (shootStartTime || null) : null,
      shoot_window_end: shootDateForProject ? (shootEndTime || null) : null,
      draft_due: booking.draft_due || null,
      delivery_due: booking.delivery_due || null,
      progress: needsBrief ? 0 : STAGE_PROGRESS['Pre-Production'],
      client_confirmed: !needsBrief,
      confirmed_at: needsBrief ? null : confirmed_at,
      from_booking: true,
      general_notes: (booking.notes || '') + extraNotes,
      editor_notes: '',
      // Pre-fills the Brief tab from the client's submitted details instead
      // of leaving it at the fully-blank default template.
      studio_brief: isCommercial && booking.notes ? commercialBriefFromBooking(title, booking.notes) : null,
      amount: booking.total_price ?? null,
      attachment_urls: booking.attachment_urls || [],
      deliverables: [
        booking.shoot_package ? 'PACKAGE: ' + booking.shoot_package : '',
        booking.deliverables ? 'DELIVERABLES: ' + booking.deliverables : '',
        booking.addons ? 'ADD-ONS: ' + booking.addons : '',
      ].filter(Boolean).join('\n'),
      shoot_dates: twilightShootDate ? [twilightShootDate] : [],
    }]).select().single()
    if (projectError) {
      notify('Project error: ' + projectError.message, 'error')
      return null
    }
    if (data) {
      await logProjectEvent(data.id, 'created', `Project created from ${booking.client_name || booking.client_email || 'client'}'s booking`, booking.client_name || booking.client_email || 'Client')
      await ensureShootTimeEntry(data.id, data.shoot_date, data.shoot_window_start, data.shoot_window_end)
      const deliverables = []
      if (booking.shoot_package) deliverables.push({ id: '1', name: booking.shoot_package, done: false })
      if (booking.deliverables) deliverables.push({ id: '2', name: booking.deliverables, done: false })
      if (booking.addons) booking.addons.split(', ').filter(Boolean).forEach((a: string, i: number) => deliverables.push({ id: String(i + 3), name: a, done: false }))
      if (deliverables.length > 0) localStorage.setItem(`deliverables_${data.id}`, JSON.stringify(deliverables))
      try {
        const driveRes = await fetch('/api/drive/folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ category: booking.category, client: data.client, projectTitle: data.title }),
        })
        const driveData = await driveRes.json()
        if (driveData.url) {
          await supabase.from('projects1').update({ drive_url: driveData.url }).eq('id', data.id)
          data.drive_url = driveData.url
        } else if (driveData.error === 'Not authenticated') {
          notify('Project created, but Google Drive isn\'t connected — no folder was made. Connect Google Drive from the dashboard, then create the folder manually from the project.', 'error')
        } else if (driveData.error) {
          notify('Project created, but the Drive folder failed: ' + driveData.error, 'error')
        }
      } catch (e) { console.error('Drive folder creation error:', e) }
      if (twilightShootDate) {
        try {
          const twRes = await fetch('/api/calendar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: `Example Content — ${data.title} (Twilight)`,
              date: twilightShootDate.date,
              startTime: twilightShootDate.start_time,
              endTime: twilightShootDate.end_time,
              clientEmail: booking.client_email,
              location: booking.address || '',
              description: `Twilight shoot for ${booking.client_name || booking.client_email}`,
            }),
          })
          const twData = await twRes.json()
          if (twData.success && twData.eventId) {
            const nextDates = [{ ...twilightShootDate, calendar_event_id: twData.eventId }]
            await supabase.from('projects1').update({ shoot_dates: nextDates }).eq('id', data.id)
            data.shoot_dates = nextDates
          } else if (!twData.success && twData.error !== 'Not authenticated') {
            notify('Project created, but the twilight calendar event failed: ' + twData.error, 'error')
          }
        } catch (e) { console.error('Twilight calendar event error:', e) }
      }
    }
    return data
  }

  // precreatedEvent lets createCalendarEvent (the "Confirm & add to calendar"
  // button) hand over the event it already made instead of this function
  // posting its own — the two used to both insert an event for the same
  // confirm click, leaving every confirmed shoot with two separate, near-
  // identical Google Calendar bookings (the stray one never linked to the
  // project, so later edits only ever patched the other).
  async function confirmBooking(booking: any, precreatedEvent?: { eventId: string; eventLink?: string }) {
    const data = await createProjectFromBooking(booking, shootDate || booking.preferred_date || null, '', startTime, endTime, needsBrief)
    // Fast path (no negotiation) — set project_id in the same write so this
    // booking never also shows up in the "ready to create project" queue.
    await supabase.from('bookings1').update({ status: 'confirmed', project_id: data?.id || null }).eq('id', booking.id)
    const finalShootDate = shootDate || booking.preferred_date || null
    if (data?.id && precreatedEvent?.eventId) {
      await supabase.from('projects1').update({ calendar_event_id: precreatedEvent.eventId }).eq('id', data.id)
    } else if (data?.id && finalShootDate && startTime && endTime) {
      try {
        const res = await fetch('/api/calendar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: `Example Content — ${booking.address || booking.shoot_package || 'Shoot'}`,
            date: finalShootDate,
            startTime, endTime,
            clientEmail: booking.client_email,
            location: booking.address || '',
            description: `Confirmed shoot for ${booking.client_name || booking.client_email}\nPackage: ${booking.shoot_package || ''}\nDeliverables: ${booking.deliverables || ''}`,
            projectId: data.id,
          }),
        })
        const calData = await res.json()
        if (!calData.success && calData.error !== 'Not authenticated') notify('Project created, but the calendar event failed: ' + calData.error, 'error')
      } catch (e) { console.error('Calendar event error:', e) }
    }
    // Send notification to client
    if (data?.id) {
      await supabase.from('notifications').insert([{
        user_email: booking.client_email,
        type: 'booking_confirmed',
        title: 'Shoot confirmed!',
        message: 'Your booking for ' + (booking.address || booking.shoot_package || 'your shoot') + ' has been confirmed.' + (shootDate ? ' Shoot date: ' + new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ',{weekday:'long',day:'numeric',month:'long',year:'numeric'}) : ''),
        project_id: data.id,
        read: false,
      }])
      // The in-app notification above only reaches someone who opens the
      // portal themselves — email them directly too, same as proposing a
      // date already does.
      try {
        await fetch('/api/notify-booking-confirmed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientEmail: booking.client_email,
            createdByEmail: booking.created_by_email,
            clientName: booking.client_name,
            title: booking.address || booking.shoot_package || null,
            location: booking.address || '',
            projectId: data.id,
            date: finalShootDate,
            startTime: finalShootDate ? startTime : null,
            endTime: finalShootDate ? endTime : null,
          }),
        })
        await logProjectEvent(data.id, 'email', `Booking confirmation emailed to ${booking.client_email}`, user?.email || null)
      } catch (e) { console.error('notify-booking-confirmed error:', e) }
    }
    loadBookings()
    return data
  }

  // Booking a discovery-call meeting is NOT a confirmation — it used to
  // create a project immediately (stage: 'Enquiry', shoot_date: null),
  // which both pulled the booking out of the active Requests queue (its
  // 'meeting_booked' status wasn't even in loadBookings's fetch filter,
  // so it just vanished) and meant the real shoot date had no path to
  // ever land on the project, since nothing linked back to the booking's
  // original request once that project existed. Now it only books the
  // calendar event and updates the booking — no project — so it stays
  // visible and actionable until studio does an actual "Confirm shoot".
  // Reuses proposed_date/start/end (no schema change) to hold the
  // meeting's own date/time; a booking is never in both this flow and
  // the separate client date-negotiation flow at once.
  async function bookMeeting(booking: any) {
    await supabase.from('bookings1').update({
      status: 'meeting_booked',
      proposed_date: shootDate || null,
      proposed_start_time: startTime || null,
      proposed_end_time: endTime || null,
    }).eq('id', booking.id)
    const meetingLabel = shootDate ? new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ',{weekday:'long',day:'numeric',month:'long',year:'numeric'}) + ' at ' + formatTime12(startTime) : ''
    await supabase.from('notifications').insert([{
      user_email: booking.client_email,
      type: 'meeting_booked',
      title: 'Meeting booked',
      message: 'We\'ve booked a meeting to discuss ' + (booking.shoot_package || booking.address || 'your project') + '.' + (meetingLabel ? ' Meeting date: ' + meetingLabel : ''),
      project_id: null,
      read: false,
    }])
    loadBookings()
  }

  async function declineBooking(id: string) {
    await supabase.from('bookings1').update({ status: 'declined' }).eq('id', id)
    loadBookings()
  }

  function mondayOf(d: Date): Date {
    const day = d.getDay() === 0 ? 7 : d.getDay()
    const monday = new Date(d)
    monday.setDate(d.getDate() - (day - 1))
    monday.setHours(0, 0, 0, 0)
    return monday
  }

  // Opens the week-calendar modal for proposing (or re-proposing) a date/time,
  // defaulting to the week containing whatever date is already on the booking.
  // Keeps the Confirm modal's start/end selects in sync with whatever the
  // client actually requested — without this, "Confirm directly" silently
  // reused leftover state from the state's hardcoded 07:30 default (or
  // whichever booking's modal was last opened), so the project and
  // calendar event could end up created at the wrong time entirely.
  function defaultEndTime(start: string) {
    const [h, m] = start.split(':').map(Number)
    const totalMin = Math.min(h * 60 + m + 270, 19 * 60)
    const snapped = Math.round(totalMin / 30) * 30
    return `${String(Math.floor(snapped / 60)).padStart(2, '0')}:${String(snapped % 60).padStart(2, '0')}`
  }

  function openConfirmModal(booking: any) {
    setSelectedBooking(booking)
    setShootDate(booking.preferred_date || '')
    const start = booking.preferred_time || '07:30'
    setStartTime(start)
    setEndTime(defaultEndTime(start))
    setMeetingMode(false)
    setNeedsBrief(false)
    setScheduleMonthOffset(0)
    setScheduleModal(true)
  }

  function openProposeModal(booking: any) {
    const base = booking.proposed_date || booking.preferred_date || new Date().toISOString().split('T')[0]
    const thisMonday = mondayOf(new Date())
    const targetMonday = mondayOf(new Date(base + 'T12:00:00'))
    const weeks = Math.round((targetMonday.getTime() - thisMonday.getTime()) / (7 * 86400000))
    setProposeBooking(booking)
    setProposeDate(base)
    setProposeStart(booking.proposed_start_time || booking.preferred_time || '07:30')
    setProposeEnd(booking.proposed_end_time || '12:00')
    setProposeWeekOffset(Math.max(0, weeks))
    setProposeModal(true)
  }

  async function loadWeekBusyFor(weekOffset: number) {
    setLoadingWeekBusy(true)
    const monday = mondayOf(new Date())
    monday.setDate(monday.getDate() + weekOffset * 7)
    const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6)
    const from = localDateKey(monday)
    const to = localDateKey(sunday)
    try {
      const res = await fetch(`/api/calendar?action=availability&from=${from}&to=${to}`)
      const data = await res.json()
      setWeekBusy(data.busyByDate || {})
    } catch (e) {
      console.error('Week availability error:', e)
      setWeekBusy({})
    }
    setLoadingWeekBusy(false)
  }

  useEffect(() => { if (proposeModal) loadWeekBusyFor(proposeWeekOffset) }, [proposeModal, proposeWeekOffset])

  // Studio proposes a date/time — the booking stays unconfirmed (no project
  // yet) until the client accepts it. Reused for both the real shoot
  // (status -> date_proposed, as before) and for re-proposing a meeting
  // time (status -> meeting_booked, staying entirely inside the meeting
  // negotiation loop — never touches date_proposed/confirmed, so it can
  // never accidentally create a project).
  async function submitProposal() {
    if (!proposeBooking || !proposeDate) return
    const isMeeting = proposeBooking.status === 'meeting_booked' || proposeBooking.status === 'meeting_alt_requested'
    setProposingDate(true)
    try {
      const { error } = await supabase.from('bookings1').update({
        status: isMeeting ? 'meeting_booked' : 'date_proposed',
        proposed_date: proposeDate,
        proposed_start_time: proposeStart,
        proposed_end_time: proposeEnd,
        client_response_message: null,
      }).eq('id', proposeBooking.id)
      if (error) { notify('Error proposing date: ' + error.message, 'error'); return }
      // Re-proposing a time (the slot they asked for opened up, they asked
      // for a different one, etc.) replaces the booking's one outstanding
      // proposal — clear any still-unread notification for the old time so
      // the client's notification popup doesn't show two different times
      // for the same booking, with no way to tell which one is current.
      await supabase.from('notifications').update({ read: true }).eq('user_email', proposeBooking.client_email).eq('type', isMeeting ? 'meeting_booked' : 'date_proposed').eq('read', false)
      await supabase.from('notifications').insert([{
        user_email: proposeBooking.client_email,
        type: isMeeting ? 'meeting_booked' : 'date_proposed',
        title: isMeeting ? 'A new meeting time has been proposed' : 'A shoot time has been proposed',
        message: 'We\'ve proposed ' + new Date(proposeDate + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long' }) + ' at ' + formatTime12(proposeStart) + (isMeeting ? ' for a call about ' : ' for ') + (proposeBooking.address || proposeBooking.shoot_package || (isMeeting ? 'your project' : 'your shoot')) + '. Please confirm or request another time.',
        project_id: null,
        read: false,
      }])
      if (!isMeeting) {
        try {
          await fetch('/api/notify-date-proposed', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              clientEmail: proposeBooking.client_email,
              createdByEmail: proposeBooking.created_by_email,
              clientName: proposeBooking.client_name,
              title: proposeBooking.address || proposeBooking.shoot_package || 'your shoot',
              date: proposeDate,
              startTime: proposeStart,
              endTime: proposeEnd,
            }),
          })
        } catch (e) { console.error('notify-date-proposed error:', e) }
      }
      setProposeModal(false)
      notify(isMeeting ? 'New meeting time sent to client' : 'Proposed time sent to client', 'success')
      loadBookings()
    } finally {
      setProposingDate(false)
    }
  }

  // The client has accepted a proposed time — create the project + calendar
  // event now (only the studio's own browser session has the Google cookies
  // needed for either), then link the booking to the new project.
  async function finalizeBooking(booking: any) {
    if (finalizingBookingId === booking.id) return
    setFinalizingBookingId(booking.id)
    try {
      const data = await createProjectFromBooking(booking, booking.proposed_date || booking.preferred_date || null, '', booking.proposed_start_time, booking.proposed_end_time)
      if (!data) return
      if (booking.proposed_date && booking.proposed_start_time && booking.proposed_end_time) {
        try {
          const res = await fetch('/api/calendar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: `Example Content — ${booking.address || booking.shoot_package || 'Shoot'}`,
              date: booking.proposed_date,
              startTime: booking.proposed_start_time,
              endTime: booking.proposed_end_time,
              clientEmail: booking.client_email,
              location: booking.address || '',
              description: `Confirmed shoot for ${booking.client_name || booking.client_email}\nPackage: ${booking.shoot_package || ''}\nDeliverables: ${booking.deliverables || ''}`,
              projectId: data.id,
            }),
          })
          const calData = await res.json()
          if (!calData.success && calData.error !== 'Not authenticated') {
            notify('Project created, but the calendar event failed: ' + calData.error, 'error')
          }
        } catch (e) { console.error('Calendar event error:', e) }
      }
      await supabase.from('bookings1').update({ project_id: data.id }).eq('id', booking.id)
      loadBookings()
      router.push('/portal/studio/projects/' + data.id)
    } finally {
      setFinalizingBookingId(null)
    }
  }

  async function handleSignOut() {
    await supabase.auth.signOut()
    router.push('/login')
  }

  async function generateBriefForBooking(index: number, address: string, propertyType: string, shootDate: string) {
    setBriefLoading(prev => ({ ...prev, [index]: true }))
    try {
      const res = await fetch('/api/property-brief', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, propertyType, shootDate }),
      })
      const data = await res.json()
      setBriefData(prev => ({ ...prev, [index]: data }))
    } catch (e) {
      setBriefData(prev => ({ ...prev, [index]: { error: 'Failed to generate brief' } }))
    }
    setBriefLoading(prev => ({ ...prev, [index]: false }))
  }


  const s = { panel: { background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7 } as React.CSSProperties }

  const pill = (label: string, color: string, bg: string) => (
    <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase' as const, padding: '3px 9px', borderRadius: 2, background: bg, color, border: `0.5px solid ${color}33`, whiteSpace: 'nowrap' as const }}>{label}</span>
  )

  if (loading) return <LoadingScreen />

  const navGroups = [
    { label: 'Overview', items: [{ id: 'dashboard', label: 'Dashboard' }] },
    { label: 'Work', items: [
      { id: 'projects', label: 'Projects' },
      { id: 'schedule', label: 'Schedule' },
      { id: 'bookings', label: 'Booking Requests', badge: (bookingCount + changeRequestCount) > 0 ? String(bookingCount + changeRequestCount) : undefined },
      { id: 'brief', label: 'Property Brief' },
    ]},
    { label: 'Team', items: [
      { id: 'team', label: 'Team & Time' },
      { id: 'equipment', label: 'Equipment' },
    ]},
    { label: 'Finance', items: [
      { id: 'finance', label: 'P&L Overview' },
    ]},
    { label: 'Clients', items: [
      { id: 'pitches', label: 'Pitch Decks' },
    ]},
  ]

  return (
    <main style={{ background: '#0E1014', minHeight: '100vh', fontFamily: 'Geist, sans-serif', color: '#C8C2BB', display: 'flex', fontSize: 13 }}>
      <ToastHost />
      <ConfirmHost />

      {/* SIDEBAR */}
      <StudioSidebar active={activeView} onViewChange={setActiveView} />

      {/* MAIN */}
      <div className="ec-studio-main" style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', minWidth: 0 }}>

        {/* ===== DASHBOARD ===== */}
        {activeView === 'dashboard' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F', position: 'sticky', top: 0, zIndex: 10 }}>
              <div>
                <TimeTrackerBar projects={dashProjects} person={tracker.person} mine={tracker.mine} others={tracker.others} now={tracker.now} busy={tracker.busy} onStart={tracker.start} onStop={tracker.stop} />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {(bookingCount + changeRequestCount) > 0 && (
                  <button onClick={() => setActiveView('bookings')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.9)', background: 'rgba(210,90,90,0.08)', cursor: 'pointer', fontFamily: 'inherit' }}>
                    {bookingCount + changeRequestCount} new {bookingCount > 0 && changeRequestCount > 0 ? 'notifications' : bookingCount > 0 ? 'request' + (bookingCount !== 1 ? 's' : '') : 'change' + (changeRequestCount !== 1 ? 's' : '')}
                  </button>
                )}
                {videoFeedbackCount > 0 && (
                  <div title="Open a delivered project's files to see and resolve it" style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.4)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)' }}>
                    🎬 {videoFeedbackCount} video feedback
                  </div>
                )}
                <button onClick={() => router.push('/portal/studio/projects')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>+ New project</button>
              </div>
            </div>
            <div style={{ padding: 28 }}>
              <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Overview</div>
              <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 14, marginBottom: 28 }}>
                {[
                  { label: 'Active projects', value: dashProjects.filter((p: any) => p.stage !== 'Enquiry' && p.stage !== 'Completed').length, sub: (() => {
                    const start = new Date(); start.setHours(0, 0, 0, 0)
                    const end = new Date(start); end.setDate(end.getDate() + 7)
                    const count = dashProjects.filter((p: any) => {
                      if (p.stage === 'Enquiry' || p.stage === 'Completed') return false
                      const dates = [p.shoot_date, ...((p.shoot_dates || []).map((d: any) => d.date))].filter(Boolean)
                      return dates.some((ds: string) => { const d = new Date(ds + 'T12:00:00'); return d >= start && d < end })
                    }).length
                    return count + ' shooting this week'
                  })() },
                  { label: 'Revision requests', value: videoFeedbackCount, sub: videoFeedbackCount > 0 ? 'Client feedback awaiting a response' : 'All clear', alert: videoFeedbackCount > 0, onClick: () => setActiveView('revisions') },
                  { label: 'In post-production', value: dashProjects.filter((p: any) => p.stage === 'Post-Production' || p.stage === 'Revisions').length, sub: 'Editing & revisions' },
                  { label: 'Ready to invoice', value: dashProjects.filter((p: any) => p.stage === 'Completed' && !p.invoice_id).length, sub: (() => { const now = new Date(); const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0); const days = Math.ceil((lastDay.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)); return days === 0 ? 'Last day of month!' : `${days} day${days !== 1 ? 's' : ''} until end of month` })(), alert: dashProjects.filter((p: any) => p.stage === 'Completed' && !p.invoice_id).length > 0 },
                ].map(({ label, value, sub, alert, onClick }: any) => (
                  <div key={label} onClick={onClick} style={{ background: 'linear-gradient(135deg, rgba(30,36,48,0.9) 0%, rgba(20,24,32,0.95) 100%)', border: '0.5px solid ' + (alert ? 'rgba(210,90,90,0.4)' : 'rgba(200,194,187,0.08)'), borderRadius: 12, padding: '20px 22px', position: 'relative', overflow: 'hidden', boxShadow: alert ? '0 0 20px rgba(210,90,90,0.08) inset' : '0 0 0 0 transparent', cursor: onClick ? 'pointer' : 'default' }}>
                    <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: '1px', background: alert ? 'linear-gradient(90deg, transparent, rgba(210,90,90,0.5), transparent)' : 'linear-gradient(90deg, transparent, rgba(200,194,187,0.12), transparent)' }} />
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
                      <div style={{ fontSize: 9, letterSpacing: '0.18em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', fontWeight: 500 }}>{label}</div>
                      <div style={{ width: 6, height: 6, borderRadius: '50%', background: alert ? 'rgba(210,90,90,0.9)' : 'rgba(100,200,130,0.7)', boxShadow: alert ? '0 0 8px rgba(210,90,90,0.6)' : '0 0 8px rgba(100,200,130,0.5)' }} />
                    </div>
                    <div style={{ fontSize: 42, fontWeight: 700, lineHeight: 1, marginBottom: 8, color: alert ? 'rgba(210,90,90,0.9)' : '#fff' }}>{value}</div>
                    <div style={{ fontSize: 11, color: alert ? 'rgba(210,90,90,0.7)' : 'rgba(200,194,187,0.3)', letterSpacing: '0.02em' }}>{sub}</div>
                  </div>
                ))}
              </div>
              <div className="ec-dash-split" style={{ display: 'grid', gridTemplateColumns: '1fr 340px', gap: 20, minWidth: 0 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 20, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: -6 }}>
                    <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>Active projects</div>
                    <button onClick={() => router.push('/portal/studio/projects')} style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>View all →</button>
                  </div>
                  {(() => {
                    const SC: Record<string,any> = {'Enquiry':{color:'rgba(200,194,187,0.55)',bg:'rgba(200,194,187,0.06)'},'Pre-Production':{color:'rgba(100,150,220,0.9)',bg:'rgba(25,45,80,0.4)'},'Shooting':{color:'rgba(210,175,80,0.9)',bg:'rgba(65,52,18,0.4)'},'Post-Production':{color:'rgba(210,90,90,0.9)',bg:'rgba(50,25,80,0.4)'},'Revisions':{color:'rgba(220,120,60,0.9)',bg:'rgba(80,35,15,0.4)'},'Awaiting Confirmation':{color:'rgba(100,200,130,0.9)',bg:'rgba(30,70,45,0.4)'},'Completed':{color:'rgba(100,200,130,0.9)',bg:'rgba(30,70,45,0.6)'}}
                    const now = new Date()
                    const in14 = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000)
                    const recentBookings = [...dashProjects].filter(p => p.from_booking).sort((a,b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()).slice(0,5)
                    const nearDelivery = [...dashProjects].filter(p => p.delivery_due && new Date(p.delivery_due) >= now && new Date(p.delivery_due) <= in14).sort((a,b) => new Date(a.delivery_due).getTime() - new Date(b.delivery_due).getTime()).slice(0,5)
                    const awaitingShoot = [...dashProjects].filter(p => p.stage === 'Pre-Production' && p.shoot_date).sort((a,b) => new Date(a.shoot_date).getTime() - new Date(b.shoot_date).getTime()).slice(0,5)

                    function ProjectRow({ p, last }: { p: any; last: boolean }) {
                      const sc = SC[p.stage] || {color:'#C8C2BB',bg:'rgba(200,194,187,0.1)'}
                      return (
                        <div onClick={() => { setModalProject(p); setModalEditing(false) }} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '11px 16px', borderBottom: last ? 'none' : '0.5px solid rgba(200,194,187,0.06)', cursor: 'pointer' }}>
                          <div style={{ flex: 1 }}>
                            <div style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB', marginBottom: 2 }}>{p.title}</div>
                            <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{p.client}{p.delivery_due ? ' · Due: ' + new Date(p.delivery_due).toLocaleDateString('en-NZ',{day:'numeric',month:'short'}) : ''}</div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <div style={{ width: 60, height: 3, background: 'rgba(200,194,187,0.07)', borderRadius: 2 }}>
                              <div style={{ height: '100%', width: p.progress + '%', background: '#C8C2BB', opacity: 0.5, borderRadius: 2 }} />
                            </div>
                            <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '2px 7px', borderRadius: 2, background: sc.bg, color: sc.color, whiteSpace: 'nowrap' }}>{stageLabel(p.stage)}</span>
                          </div>
                        </div>
                      )
                    }

                    return (
                      <>
                        {[
                          { label: 'Recent bookings', projects: recentBookings, color: 'rgba(100,150,220,0.9)' },
                          { label: 'Approaching delivery', projects: nearDelivery, color: 'rgba(220,120,60,0.9)' },
                          { label: 'Awaiting shoot', projects: awaitingShoot, color: 'rgba(210,90,90,0.9)' },
                        ].map(({ label, projects, color }) => (
                          <div key={label}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                              <div style={{ width: 6, height: 6, borderRadius: '50%', background: color }} />
                              <span style={{ fontSize: 10, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)' }}>{label}</span>
                            </div>
                            <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden' }}>
                              {projects.length === 0 ? (
                                <div style={{ padding: '14px 16px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>No projects</div>
                              ) : projects.map((p, i) => <ProjectRow key={p.id} p={p} last={i === projects.length - 1} />)}
                            </div>
                          </div>
                        ))}
                      </>
                    )
                  })()}
                  {recentDeliveries.length > 0 && (
                    <div style={{ marginTop: 20 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                        <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>Recent deliveries</div>
                        <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.3)' }}>scroll →</span>
                      </div>
                      <div style={{ display: 'flex', gap: 12, overflowX: 'auto', paddingBottom: 8 }}>
                        {recentDeliveries.map((p: any) => (
                          <div key={p.id} onClick={() => setDeliveryModal(p)} style={{ flexShrink: 0, width: 200, background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden', cursor: 'pointer' }}>
                            <div style={{ height:110, background:'#0a0c10', position:'relative', overflow:'hidden', borderBottom:'0.5px solid rgba(200,194,187,0.06)', pointerEvents:'none' }}>
                              {p.drive_url ? (
                                <StudioDriveThumb driveUrl={p.drive_url} />
                              ) : (
                                <div style={{ width:'100%', height:'100%', display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', gap:6 }}>
                                  <span style={{ fontSize:22, opacity:0.25 }}>📁</span>
                                  <span style={{ fontSize:9, color:'rgba(200,194,187,0.25)', letterSpacing:'0.08em', textTransform:'uppercase' }}>Coming soon</span>
                                </div>
                              )}
                            </div>
                            <div style={{ padding: '11px 13px' }}>
                              <div style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB', marginBottom: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.title}</div>
                              <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginBottom: 8 }}>{p.client}</div>
                              {(() => {
                                // Folder activity alone doesn't mean the job is
                                // actually done — shows the real pipeline stage
                                // instead of a blanket "Delivered" now that this
                                // card can surface a project at any stage.
                                const sc: Record<string, { color: string; bg: string; border: string }> = {
                                  'Enquiry': { color: 'rgba(200,194,187,0.7)', bg: 'rgba(200,194,187,0.1)', border: 'rgba(200,194,187,0.25)' },
                                  'Pre-Production': { color: 'rgba(100,150,220,0.9)', bg: 'rgba(25,45,80,0.4)', border: 'rgba(100,150,220,0.3)' },
                                  'Shooting': { color: 'rgba(210,175,80,0.9)', bg: 'rgba(65,52,18,0.4)', border: 'rgba(210,175,80,0.3)' },
                                  'Post-Production': { color: 'rgba(210,90,90,0.9)', bg: 'rgba(50,25,80,0.4)', border: 'rgba(210,90,90,0.3)' },
                                  'Revisions': { color: 'rgba(220,120,60,0.9)', bg: 'rgba(80,35,15,0.4)', border: 'rgba(220,120,60,0.3)' },
                                  'Awaiting Confirmation': { color: 'rgba(100,200,130,0.9)', bg: 'rgba(30,70,45,0.4)', border: 'rgba(100,200,130,0.3)' },
                                  'Completed': { color: 'rgba(100,200,130,0.9)', bg: 'rgba(30,70,45,0.6)', border: 'rgba(100,200,130,0.3)' },
                                }
                                const c = sc[p.stage] || sc['Enquiry']
                                return <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '2px 7px', borderRadius: 2, background: c.bg, color: c.color, border: `0.5px solid ${c.border}` }}>{stageLabel(p.stage)}</span>
                              })()}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                  {userRole === 'studio' && (
                    <div>
                      <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Booking requests</div>
                      <div style={{ background: bookingCount > 0 ? 'rgba(210,90,90,0.06)' : '#1A1F28', border: '0.5px solid ' + (bookingCount > 0 ? 'rgba(210,90,90,0.25)' : 'rgba(200,194,187,0.09)'), borderRadius: 7, padding: '16px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <div style={{ fontSize: 20, fontWeight: 600, color: (bookingCount + changeRequestCount) > 0 ? 'rgba(210,90,90,0.9)' : '#C8C2BB' }}>{bookingCount + changeRequestCount}</div>
                          <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 2 }}>
                            {bookingCount > 0 && <span>{bookingCount} booking request{bookingCount !== 1 ? 's' : ''}</span>}
                            {bookingCount > 0 && changeRequestCount > 0 && <span> · </span>}
                            {changeRequestCount > 0 && <span style={{ color: 'rgba(210,90,90,0.8)' }}>{changeRequestCount} change request{changeRequestCount !== 1 ? 's' : ''}</span>}
                            {bookingCount === 0 && changeRequestCount === 0 && <span>No pending requests</span>}
                          </div>
                        </div>
                        {(bookingCount + changeRequestCount) > 0 && <button onClick={() => setActiveView('bookings')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.9)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Review →</button>}
                      </div>
                    </div>
                  )}
                  {(() => {
                    const liveFor = (person: string) => tracker.timers.find(t => t.person === person)
                    const people = Array.from(new Set([...teamRoster, ...weeklyTimeTotals.map(w => w.person), ...tracker.timers.map(t => t.person)].filter(Boolean)))
                    const WEEK_REF_HOURS = 40
                    const RING_COLORS = ['rgba(100,200,130,0.85)', 'rgba(100,150,220,0.85)', 'rgba(210,175,80,0.85)']
                    if (people.length === 0) return null
                    return (
                      <div>
                        <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 14 }}>Time tracking — this week</div>
                        <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 16px', display: 'flex', justifyContent: 'space-around', flexWrap: 'wrap' as const, gap: 16 }}>
                          {people.map((person, i) => {
                            const stored = weeklyTimeTotals.find(w => w.person === person)?.hours || 0
                            const live = liveFor(person)
                            const liveHours = live ? (tracker.now - new Date(live.started_at).getTime()) / 3600000 : 0
                            const total = stored + liveHours
                            return (
                              <div key={person} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                                <div style={{ position: 'relative' }}>
                                  <RingProgress pct={(total / WEEK_REF_HOURS) * 100} color={RING_COLORS[i % RING_COLORS.length]} label={`${total.toFixed(1)}h`} sublabel={`of ${WEEK_REF_HOURS}h`} />
                                  {live && <span style={{ position: 'absolute', top: -2, right: -2, width: 9, height: 9, borderRadius: '50%', background: 'rgba(210,90,90,0.9)', boxShadow: '0 0 6px rgba(210,90,90,0.8)', border: '2px solid #1A1F28' }} />}
                                </div>
                                <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.55)', textAlign: 'center' as const }}>{person}{live && <span style={{ color: 'rgba(210,90,90,0.85)', display: 'block', fontSize: 9 }}>tracking now</span>}</div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })()}
                  <div style={{ marginTop: 28 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                      <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>To do</div>
                      <button onClick={() => router.push('/portal/studio/todos')} style={{ fontSize: 11, color: 'rgba(200,194,187,0.35)', background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>View all →</button>
                    </div>
                    <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '14px 18px' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
                        <input value={newTodoText} onChange={e => setNewTodoText(e.target.value)} onKeyDown={e => e.key === 'Enter' && addTodo()} placeholder="Add a task..." style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} />
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' as const }}>
                          {(() => {
                            const todayStr = localDateKey(new Date())
                            const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1)
                            const tomorrowStr = localDateKey(tomorrow)
                            return (
                              <>
                                <button onClick={() => setNewTodoDate(d => d === todayStr ? '' : todayStr)} style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '8px 12px', borderRadius: 4, border: `0.5px solid ${newTodoDate === todayStr ? '#C8C2BB' : 'rgba(200,194,187,0.15)'}`, background: newTodoDate === todayStr ? 'rgba(200,194,187,0.08)' : 'transparent', color: newTodoDate === todayStr ? '#C8C2BB' : 'rgba(200,194,187,0.4)', cursor: 'pointer', fontFamily: 'inherit' }}>Today</button>
                                <button onClick={() => setNewTodoDate(d => d === tomorrowStr ? '' : tomorrowStr)} style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '8px 12px', borderRadius: 4, border: `0.5px solid ${newTodoDate === tomorrowStr ? '#C8C2BB' : 'rgba(200,194,187,0.15)'}`, background: newTodoDate === tomorrowStr ? 'rgba(200,194,187,0.08)' : 'transparent', color: newTodoDate === tomorrowStr ? '#C8C2BB' : 'rgba(200,194,187,0.4)', cursor: 'pointer', fontFamily: 'inherit' }}>Tomorrow</button>
                              </>
                            )
                          })()}
                          <input type="date" value={newTodoDate} onChange={e => setNewTodoDate(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 11, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', flex: 1, minWidth: 0 }} />
                          <button onClick={addTodo} disabled={!newTodoText.trim()} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 4, background: newTodoText.trim() ? '#C8C2BB' : 'rgba(200,194,187,0.1)', color: newTodoText.trim() ? '#111' : 'rgba(200,194,187,0.3)', border: 'none', cursor: newTodoText.trim() ? 'pointer' : 'not-allowed', fontWeight: 500, fontFamily: 'inherit' }}>+ Add</button>
                        </div>
                      </div>
                      {todos.length === 0 ? (
                        <div style={{ padding: '10px 4px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>Nothing on the list — add a task above</div>
                      ) : todos.slice(0, 8).map((t: any) => {
                        const todayStr = localDateKey(new Date())
                        const overdue = t.due_date && !t.done && t.due_date < todayStr
                        const dateLabel = t.due_date ? (t.due_date === todayStr ? 'Today' : (() => { const tmw = new Date(); tmw.setDate(tmw.getDate() + 1); return t.due_date === localDateKey(tmw) ? 'Tomorrow' : new Date(t.due_date + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) })()) : null
                        return (
                          <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 4px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                            <div onClick={() => toggleTodo(t.id, t.done)} style={{ width: 16, height: 16, borderRadius: 4, border: `1.5px solid ${t.done ? 'rgba(100,200,130,0.6)' : 'rgba(200,194,187,0.25)'}`, background: t.done ? 'rgba(100,200,130,0.15)' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
                              {t.done && <span style={{ fontSize: 10, color: 'rgba(100,200,130,0.9)' }}>✓</span>}
                            </div>
                            <div style={{ flex: 1, fontSize: 12, color: t.done ? 'rgba(200,194,187,0.3)' : '#C8C2BB', textDecoration: t.done ? 'line-through' : 'none' }}>{t.text}</div>
                            {dateLabel && <span style={{ fontSize: 10, letterSpacing: '0.05em', textTransform: 'uppercase' as const, color: overdue ? 'rgba(210,90,90,0.8)' : 'rgba(200,194,187,0.35)' }}>{overdue ? '⚠ ' : ''}{dateLabel}</span>}
                            <button onClick={() => deleteTodo(t.id)} style={{ fontSize: 14, color: 'rgba(200,194,187,0.25)', background: 'transparent', border: 'none', cursor: 'pointer', lineHeight: 1, padding: '0 2px' }}>×</button>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
        {activeView === 'projects' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div><div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Projects</div><div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>8 active · 2 awaiting delivery · 24 completed</div></div>
              <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
            </div>
            <div style={{ padding: 28 }}>
              <div style={s.panel}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead><tr>{['Project','Category','Shoot date','Budget','Spent','Progress','Status'].map(h => <th key={h} style={{ fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.25)', padding: '10px 18px', textAlign: 'left', borderBottom: '0.5px solid rgba(200,194,187,0.09)', fontWeight: 400 }}>{h}</th>)}</tr></thead>
                  <tbody>
                    {[
                      { name: '14 Clifton Rd', client: 'Blackwell Properties', cat: 'Property', date: '14 Jun', budget: '$1,480', spent: '$1,120', progress: 80, status: 'Editing', sc: 'rgba(100,200,130,0.85)', sb: 'rgba(30,70,45,0.5)' },
                      { name: 'Orchard Lane Dev.', client: 'Blackwell Properties', cat: 'Property', date: '28 Jun', budget: '$2,100', spent: '$880', progress: 45, status: 'Shooting', sc: 'rgba(210,175,80,0.85)', sb: 'rgba(65,52,18,0.5)' },
                      { name: 'Black Barn — Brand', client: 'Black Barn Retreats', cat: 'Commercial', date: '19 Jun', budget: '$1,780', spent: '$340', progress: 20, status: 'Pre-prod', sc: 'rgba(100,150,220,0.85)', sb: 'rgba(25,45,80,0.5)' },
                      { name: 'Elephant Hill Winery', client: 'Elephant Hill', cat: 'Commercial', date: '2 Jun', budget: '$1,330', spent: '$1,290', progress: 95, status: 'Review', sc: 'rgba(100,200,130,0.85)', sb: 'rgba(30,70,45,0.5)' },
                      { name: 'Mission Heights', client: "Bayleys Hawke's Bay", cat: 'Property', date: '17 Jun', budget: '$890', spent: '—', progress: 5, status: 'Scheduled', sc: 'rgba(100,150,220,0.85)', sb: 'rgba(25,45,80,0.5)' },
                    ].map((p, i) => (
                      <tr key={i} style={{ cursor: 'pointer' }}>
                        <td style={{ padding: '12px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}><div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{p.name}</div><div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{p.client}</div></td>
                        <td style={{ padding: '12px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}><span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '3px 9px', borderRadius: 2, background: 'rgba(200,194,187,0.1)', color: '#C8C2BB', border: '0.5px solid rgba(200,194,187,0.2)' }}>{p.cat}</span></td>
                        <td style={{ padding: '12px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{p.date}</td>
                        <td style={{ padding: '12px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: '#C8C2BB' }}>{p.budget}</td>
                        <td style={{ padding: '12px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: 'rgba(100,200,130,0.85)' }}>{p.spent}</td>
                        <td style={{ padding: '12px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <div style={{ flex: 1, minWidth: 60, height: 3, background: 'rgba(200,194,187,0.08)', borderRadius: 2 }}><div style={{ height: '100%', width: `${p.progress}%`, background: '#C8C2BB', opacity: 0.6, borderRadius: 2 }} /></div>
                            <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{p.progress}%</span>
                          </div>
                        </td>
                        <td style={{ padding: '12px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>{pill(p.status, p.sc, p.sb)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
        {/* ===== SCHEDULE ===== */}
        {activeView === 'schedule' && (() => {
          const now = new Date()
          // "Enquiry" stage covers both brand-new enquiries and property jobs whose
          // brief has been sent but not yet approved by the client (approval is what
          // advances a project to Pre-Production) — so this one filter covers both.
          const preProd = scheduleProjects
            .filter((p: any) => p.stage === 'Enquiry')
            .sort((a: any, b: any) => {
              const aDate = a.draft_due || a.shoot_date || '9999'
              const bDate = b.draft_due || b.shoot_date || '9999'
              return aDate < bDate ? -1 : 1
            })
          // Each project can contribute more than one upcoming shoot: its primary
          // shoot_date plus any additional shoot_dates entries added for multi-day jobs.
          const upcomingShoots = scheduleProjects
            .flatMap((p: any) => {
              const occurrences: { key: string; p: any; date: string; note?: string; startTime?: string; endTime?: string }[] = []
              if (p.shoot_date && new Date(p.shoot_date) >= now) occurrences.push({ key: p.id, p, date: p.shoot_date, startTime: p.shoot_window_start, endTime: p.shoot_window_end })
              ;(p.shoot_dates || []).forEach((d: any) => {
                if (d.date && new Date(d.date) >= now) occurrences.push({ key: p.id + '-' + d.id, p, date: d.date, note: d.notes || 'Additional shoot date', startTime: d.start_time, endTime: d.end_time })
              })
              return occurrences
            })
            .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())

          function ProjectRow({ p, i, total, displayDate, note, startTime, endTime }: { p: any; i: number; total: number; displayDate?: string; note?: string; startTime?: string; endTime?: string }) {
            const dateVal = displayDate || p.shoot_date
            const STAGE_C: Record<string,any> = {
              'Enquiry': {color:'rgba(200,194,187,0.55)',bg:'rgba(200,194,187,0.06)'},
              'Pre-Production': {color:'rgba(100,150,220,0.9)',bg:'rgba(25,45,80,0.4)'},
              'Shooting': {color:'rgba(210,175,80,0.9)',bg:'rgba(65,52,18,0.4)'},
              'Post-Production': {color:'rgba(210,90,90,0.9)',bg:'rgba(50,25,80,0.4)'},
              'Revisions': {color:'rgba(220,120,60,0.9)',bg:'rgba(80,35,15,0.4)'},
              'Awaiting Confirmation': {color:'rgba(100,200,130,0.9)',bg:'rgba(30,70,45,0.4)'},
            }
            const sc = STAGE_C[p.stage] || {color:'#C8C2BB',bg:'rgba(200,194,187,0.1)'}
            return (
              <div onClick={() => { setModalProject(p); setModalEditing(false) }} style={{ display: 'flex', gap: 14, padding: '13px 18px', borderBottom: i < total - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: 'pointer', alignItems: 'center' }}>
                {dateVal ? (
                  <div style={{ width: 42, flexShrink: 0, textAlign: 'center', background: 'rgba(61,71,86,0.3)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 5, padding: '6px 4px' }}>
                    <div style={{ fontSize: 16, fontWeight: 600, color: '#fff', lineHeight: 1 }}>{new Date(dateVal + 'T12:00:00').getDate()}</div>
                    <div style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{new Date(dateVal + 'T12:00:00').toLocaleDateString('en-NZ',{month:'short'})}</div>
                  </div>
                ) : (
                  <div style={{ width: 42, flexShrink: 0, textAlign: 'center', background: 'rgba(61,71,86,0.15)', border: '0.5px solid rgba(200,194,187,0.06)', borderRadius: 5, padding: '6px 4px' }}>
                    <div style={{ fontSize: 9, color: 'rgba(200,194,187,0.25)', textTransform: 'uppercase' }}>No date</div>
                  </div>
                )}
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB', marginBottom: 3 }}>{p.title}</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>
                    {p.client}
                    {startTime ? ' · ' + formatTime12(startTime) + (endTime ? '–' + formatTime12(endTime) : '') : ''}
                    {p.address ? ' · ' + p.address.split(',')[0] : ''}
                    {note ? ' · ' + note : ''}
                    {p.draft_due ? ' · Brief due: ' + new Date(p.draft_due + 'T12:00:00').toLocaleDateString('en-NZ',{day:'numeric',month:'short'}) : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                  <div style={{ width: 60, height: 3, background: 'rgba(200,194,187,0.07)', borderRadius: 2 }}>
                    <div style={{ height: '100%', width: p.progress + '%', background: '#C8C2BB', opacity: 0.5, borderRadius: 2 }} />
                  </div>
                  <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '3px 8px', borderRadius: 2, background: sc.bg, color: sc.color, whiteSpace: 'nowrap' }}>{stageLabel(p.stage)}</span>
                </div>
              </div>
            )
          }

          return (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F', position: 'sticky', top: 0, zIndex: 10 }}>
                <div>
                  <div style={{ fontSize: 22, fontWeight: 800, color: '#fff', letterSpacing: '-0.02em', textTransform: 'uppercase', fontStyle: 'italic' }}>Schedule</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 2 }}>{upcomingShoots.length} upcoming shoot{upcomingShoots.length !== 1 ? 's' : ''}{userRole === 'studio' ? ` · ${preProd.length} enquir${preProd.length !== 1 ? 'ies' : 'y'} / awaiting brief` : ''}{' · '}{meetings.filter((m: any) => new Date(m.date) >= now).length} meeting{meetings.filter((m: any) => new Date(m.date) >= now).length !== 1 ? 's' : ''} booked</div>
                </div>
                <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
              </div>
              <div style={{ padding: '28px 28px 0 28px' }}>
              {/* MEETINGS BOOKED IN — separate from shoots, since Google Calendar has
                  no concept of "meeting vs shoot" for us to tell apart on our own;
                  meetings1 is the only place that distinction exists. */}
              {(() => {
                const upcomingMeetings = meetings
                  .filter((m: any) => new Date(m.date) >= now)
                  .sort((a: any, b: any) => (a.date + a.start_time).localeCompare(b.date + b.start_time))
                if (upcomingMeetings.length === 0) return null
                return (
                  <div style={{ background: '#1A1F28', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 7, overflow: 'hidden', marginBottom: 24 }}>
                    <div style={{ padding: '13px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', fontSize: 12, fontWeight: 500, color: '#C8C2BB', display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'rgba(100,150,220,0.9)', flexShrink: 0 }} />
                      Meetings booked in
                    </div>
                    {upcomingMeetings.map((m: any, i: number) => {
                      const linkedProject = scheduleProjects.find((p: any) => p.id === m.project_id)
                      return (
                        <div key={m.id} onClick={() => linkedProject && setModalProject(linkedProject)} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '13px 18px', borderBottom: i < upcomingMeetings.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: linkedProject ? 'pointer' : 'default' }}>
                          <div style={{ width: 42, flexShrink: 0, textAlign: 'center', background: 'rgba(25,45,80,0.4)', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 5, padding: '6px 4px' }}>
                            <div style={{ fontSize: 16, fontWeight: 600, color: '#fff', lineHeight: 1 }}>{new Date(m.date + 'T12:00:00').getDate()}</div>
                            <div style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)', textTransform: 'uppercase' }}>{new Date(m.date + 'T12:00:00').toLocaleDateString('en-NZ', { month: 'short' })}</div>
                          </div>
                          <div style={{ flex: 1 }}>
                            <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB', marginBottom: 3 }}>{m.title || m.client_name}</div>
                            <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>
                              {m.client_name}{m.client_email ? ' · ' + m.client_email : ''} · {formatTime12(m.start_time)}–{formatTime12(m.end_time)}
                              {linkedProject ? ' · ' + linkedProject.title : ''}
                            </div>
                          </div>
                          <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '3px 8px', borderRadius: 2, background: 'rgba(100,150,220,0.15)', color: 'rgba(100,150,220,0.9)', whiteSpace: 'nowrap' }}>Meeting</span>
                        </div>
                      )
                    })}
                  </div>
                )
              })()}
              {/* WEEKLY SCHEDULE — hour-grid week view with Auckland/Waikato weather */}
              {(() => {
                const WEATHER_ICONS: Record<number, string> = { 0: '☀️', 1: '🌤️', 2: '⛅', 3: '☁️', 45: '🌫️', 48: '🌫️', 51: '🌦️', 53: '🌦️', 55: '🌦️', 61: '🌧️', 63: '🌧️', 65: '🌧️', 71: '🌨️', 73: '🌨️', 75: '🌨️', 80: '🌧️', 81: '🌧️', 82: '🌧️', 95: '⛈️', 96: '⛈️', 99: '⛈️' }
                const weatherIcon = (code: number) => WEATHER_ICONS[code] ?? '🌡️'
                const toHours = (t: string) => { const [h, m] = t.split(':').map(Number); return h + (m || 0) / 60 }
                const GRID_START = 6, GRID_END = 20, ROW_H = 26
                const STAGE_C: Record<string, { color: string; bg: string }> = { 'Enquiry': {color:'rgba(200,194,187,0.55)',bg:'rgba(61,71,86,0.5)'}, 'Pre-Production': {color:'rgba(100,150,220,0.9)',bg:'rgba(25,45,80,0.75)'}, 'Shooting': {color:'rgba(210,175,80,0.9)',bg:'rgba(65,52,18,0.75)'}, 'Post-Production': {color:'rgba(160,100,220,0.9)',bg:'rgba(50,25,80,0.75)'}, 'Revisions': {color:'rgba(220,120,60,0.9)',bg:'rgba(80,35,15,0.75)'}, 'Awaiting Confirmation': {color:'rgba(100,200,130,0.9)',bg:'rgba(30,70,45,0.75)'} }

                const today = new Date(); today.setHours(0, 0, 0, 0)
                const dow = today.getDay() === 0 ? 6 : today.getDay() - 1
                const monday = new Date(today); monday.setDate(today.getDate() - dow + weekOffset * 7)
                const days = Array.from({ length: 5 }, (_, i) => { const d = new Date(monday); d.setDate(monday.getDate() + i); return d })
                const friday = days[4]

                type ShootOcc = { key: string; project: any; date: string; start?: string; end?: string }
                const occurrences: ShootOcc[] = []
                dashProjects.forEach((p: any) => {
                  if (p.shoot_date) occurrences.push({ key: p.id, project: p, date: p.shoot_date, start: p.shoot_window_start, end: p.shoot_window_end })
                  ;(p.shoot_dates || []).forEach((d: any) => { if (d.date) occurrences.push({ key: p.id + '-' + d.id, project: p, date: d.date, start: d.start_time, end: d.end_time }) })
                })
                const occByDate: Record<string, ShootOcc[]> = {}
                occurrences.forEach(occ => { if (!occByDate[occ.date]) occByDate[occ.date] = []; occByDate[occ.date].push(occ) })

                return (
                  <div style={{ marginBottom: 28 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                      <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)' }}>Weekly schedule</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{monday.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} – {friday.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                        <div style={{ display: 'flex', gap: 4 }}>
                          <button onClick={() => setWeekOffset(w => w - 1)} style={{ width: 26, height: 26, borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.15)', background: 'transparent', color: 'rgba(200,194,187,0.5)', cursor: 'pointer', fontFamily: 'inherit' }}>‹</button>
                          <button onClick={() => setWeekOffset(0)} disabled={weekOffset === 0} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '0 10px', borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.15)', background: weekOffset === 0 ? 'rgba(200,194,187,0.06)' : 'transparent', color: 'rgba(200,194,187,0.5)', cursor: weekOffset === 0 ? 'default' : 'pointer', fontFamily: 'inherit' }}>Today</button>
                          <button onClick={() => setWeekOffset(w => w + 1)} style={{ width: 26, height: 26, borderRadius: 4, border: '0.5px solid rgba(200,194,187,0.15)', background: 'transparent', color: 'rgba(200,194,187,0.5)', cursor: 'pointer', fontFamily: 'inherit' }}>›</button>
                        </div>
                      </div>
                    </div>
                    <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden' }}>
                      <div style={{ display: 'grid', gridTemplateColumns: '38px repeat(5, 1fr)', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}>
                        <div />
                        {days.map((d) => {
                          const key = localDateKey(d)
                          const isToday = d.toDateString() === new Date().toDateString()
                          const w = weatherByDate[key]
                          return (
                            <div key={key} style={{ padding: '6px 4px', textAlign: 'center', borderLeft: '0.5px solid rgba(200,194,187,0.06)', background: isToday ? 'rgba(200,194,187,0.04)' : 'transparent' }}>
                              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', gap: 4 }}>
                                <span style={{ fontSize: 9, letterSpacing: '0.1em', textTransform: 'uppercase', color: isToday ? '#C8C2BB' : 'rgba(200,194,187,0.35)' }}>{d.toLocaleDateString('en-NZ', { weekday: 'short' })}</span>
                                <span style={{ fontSize: 12, fontWeight: isToday ? 700 : 500, color: isToday ? '#fff' : 'rgba(200,194,187,0.7)' }}>{d.getDate()}</span>
                              </div>
                              {w ? (
                                <div style={{ fontSize: 8.5, color: 'rgba(200,194,187,0.4)', lineHeight: 1.4, marginTop: 2 }}>
                                  <span title="Auckland">🏙️{weatherIcon(w.akl.code)} {Math.round(w.akl.min)}–{Math.round(w.akl.max)}°</span>
                                  {w.wko && <span title="Waikato"> · 🚜{weatherIcon(w.wko.code)} {Math.round(w.wko.min)}–{Math.round(w.wko.max)}°</span>}
                                </div>
                              ) : (
                                <div style={{ fontSize: 9, color: 'rgba(200,194,187,0.15)' }}>—</div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '38px repeat(5, 1fr)', position: 'relative', maxHeight: 360, overflowY: 'auto' }}>
                        <div>
                          {Array.from({ length: GRID_END - GRID_START }, (_, i) => GRID_START + i).map(h => (
                            <div key={h} style={{ height: ROW_H, fontSize: 8, color: 'rgba(200,194,187,0.25)', textAlign: 'right', paddingRight: 4, position: 'relative' }}>
                              <span style={{ position: 'absolute', top: -5, right: 4 }}>{h === 12 ? '12p' : h > 12 ? (h - 12) + 'p' : h + 'a'}</span>
                            </div>
                          ))}
                        </div>
                        {days.map((d) => {
                          const key = localDateKey(d)
                          const isToday = d.toDateString() === new Date().toDateString()
                          const occs = occByDate[key] || []
                          const timed = occs.filter(o => o.start)
                          const untimed = occs.filter(o => !o.start)
                          return (
                            <div key={key} style={{ position: 'relative', borderLeft: '0.5px solid rgba(200,194,187,0.06)', background: isToday ? 'rgba(200,194,187,0.02)' : 'transparent' }}>
                              {Array.from({ length: GRID_END - GRID_START }, (_, i) => GRID_START + i).map(h => (
                                <div key={h} style={{ height: ROW_H, borderBottom: '0.5px solid rgba(200,194,187,0.04)' }} />
                              ))}
                              {untimed.length > 0 && (
                                <div style={{ position: 'absolute', top: 2, left: 2, right: 2, display: 'flex', flexDirection: 'column', gap: 2, zIndex: 1 }}>
                                  {untimed.map(occ => {
                                    const sc = STAGE_C[occ.project.stage] || { color: '#C8C2BB', bg: 'rgba(200,194,187,0.15)' }
                                    return (
                                      <div key={occ.key} onClick={() => setModalProject(occ.project)} title={occ.project.title + ' (no time set)'} style={{ fontSize: 9, padding: '2px 5px', borderRadius: 3, background: sc.bg, color: sc.color, cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{occ.project.title}</div>
                                    )
                                  })}
                                </div>
                              )}
                              {timed.map((occ, oi) => {
                                const sh = Math.min(Math.max(toHours(occ.start!), GRID_START), GRID_END)
                                const eh = occ.end ? Math.min(Math.max(toHours(occ.end), sh + 0.5), GRID_END) : sh + 1
                                const top = (sh - GRID_START) * ROW_H
                                const height = Math.max((eh - sh) * ROW_H, 16)
                                const sc = STAGE_C[occ.project.stage] || { color: '#C8C2BB', bg: 'rgba(200,194,187,0.15)' }
                                const widthPct = timed.length > 1 ? 100 / timed.length : 100
                                return (
                                  <div key={occ.key} onClick={() => setModalProject(occ.project)} style={{ position: 'absolute', top, left: `${oi * widthPct}%`, width: `calc(${widthPct}% - 3px)`, height, background: sc.bg, border: `0.5px solid ${sc.color}`, borderRadius: 3, padding: '2px 4px', cursor: 'pointer', overflow: 'hidden', zIndex: 2, lineHeight: 1.25 }}>
                                    <div style={{ fontSize: 9, fontWeight: 500, color: sc.color, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{occ.project.title}</div>
                                    {height >= 24 && <div style={{ fontSize: 8, color: 'rgba(200,194,187,0.45)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{formatTime12(occ.start!)}{occ.end ? '–' + formatTime12(occ.end) : ''}</div>}
                                  </div>
                                )
                              })}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )
              })()}
              </div>
              <div className="ec-form-grid-2" style={{ padding: 28, display: 'grid', gridTemplateColumns: userRole === 'studio' ? '1fr 1fr' : '1fr', gap: 20 }}>
                {userRole === 'studio' && (
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
                      <div style={{ width: 7, height: 7, borderRadius: '50%', background: 'rgba(100,150,220,0.9)' }} />
                      <span style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)' }}>Enquiries & awaiting brief</span>
                      <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.25)', marginLeft: 4 }}>sorted by brief due then shoot date</span>
                    </div>
                    <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden' }}>
                      {preProd.length === 0 ? (
                        <div style={{ padding: '28px 18px', textAlign: 'center', color: 'rgba(200,194,187,0.25)', fontSize: 12 }}>No enquiries or projects awaiting a brief</div>
                      ) : preProd.map((p: any, i: number) => <ProjectRow key={p.id} p={p} i={i} total={preProd.length} />)}
                    </div>
                  </div>
                )}
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
                    <div style={{ width: 7, height: 7, borderRadius: '50%', background: 'rgba(210,175,80,0.9)' }} />
                    <span style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)' }}>Upcoming shoots</span>
                    <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.25)', marginLeft: 4 }}>sorted by shoot date</span>
                  </div>
                  <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, overflow: 'hidden' }}>
                    {upcomingShoots.length === 0 ? (
                      <div style={{ padding: '28px 18px', textAlign: 'center', color: 'rgba(200,194,187,0.25)', fontSize: 12 }}>No upcoming shoots scheduled</div>
                    ) : upcomingShoots.map((occ, i: number) => <ProjectRow key={occ.key} p={occ.p} i={i} total={upcomingShoots.length} displayDate={occ.date} note={occ.note} startTime={occ.startTime} endTime={occ.endTime} />)}
                  </div>
                </div>
              </div>
            </div>
          )
        })()}

        {/* ===== BOOKINGS ===== */}
        {activeView === 'bookings' && userRole !== 'studio' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Booking Requests</div>
              <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
            </div>
            <div style={{ padding: 28, textAlign: 'center', paddingTop: 80 }}>
              <div style={{ fontSize: 40, marginBottom: 16, opacity: 0.3 }}>🔒</div>
              <div style={{ fontSize: 14, color: 'rgba(200,194,187,0.4)' }}>You don't have access to booking requests.</div>
            </div>
          </div>
        )}
        {activeView === 'bookings' && userRole === 'studio' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Booking Requests</div>
                <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{bookingCount} pending request{bookingCount !== 1 ? 's' : ''} awaiting review</div>
              </div>
              <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
            </div>
            <div style={{ padding: 28, display: 'flex', flexDirection: 'column', gap: 12 }}>
              {bookings.length === 0 && (
                <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '40px 28px', textAlign: 'center', color: 'rgba(200,194,187,0.3)', fontSize: 13 }}>
                  No pending booking requests
                </div>
              )}
              {bookings.map((booking, i) => (
                <div key={booking.id} style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '18px 20px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16 }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                        <span style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{booking.address || booking.shoot_package || 'New booking'}</span>
                        <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '3px 9px', borderRadius: 2, background: 'rgba(200,194,187,0.1)', color: '#C8C2BB', border: '0.5px solid rgba(200,194,187,0.2)' }}>{booking.category}</span>
                        {(() => {
                          const statusLabel: Record<string, string> = { pending: 'Pending', date_proposed: 'Awaiting client', alt_requested: 'Wants a different time', meeting_booked: 'Meeting booked', meeting_alt_requested: 'Wants a different meeting time', confirmed: 'Confirmed — create project' }
                          const statusColor: Record<string, { bg: string; color: string; border: string }> = {
                            pending: { bg: 'rgba(210,175,80,0.15)', color: 'rgba(210,175,80,0.9)', border: 'rgba(210,175,80,0.25)' },
                            date_proposed: { bg: 'rgba(100,150,220,0.15)', color: 'rgba(100,150,220,0.9)', border: 'rgba(100,150,220,0.25)' },
                            alt_requested: { bg: 'rgba(210,90,90,0.15)', color: 'rgba(210,90,90,0.9)', border: 'rgba(210,90,90,0.25)' },
                            meeting_booked: { bg: 'rgba(160,100,220,0.15)', color: 'rgba(160,100,220,0.9)', border: 'rgba(160,100,220,0.25)' },
                            meeting_alt_requested: { bg: 'rgba(210,90,90,0.15)', color: 'rgba(210,90,90,0.9)', border: 'rgba(210,90,90,0.25)' },
                            confirmed: { bg: 'rgba(100,200,130,0.15)', color: 'rgba(100,200,130,0.9)', border: 'rgba(100,200,130,0.25)' },
                          }
                          const sc = statusColor[booking.status] || statusColor.pending
                          return <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '3px 9px', borderRadius: 2, background: sc.bg, color: sc.color, border: `0.5px solid ${sc.border}` }}>{statusLabel[booking.status] || booking.status}</span>
                        })()}
                      </div>
                      {booking.status === 'date_proposed' && (
                        <div style={{ marginBottom: 10, padding: '10px 14px', background: 'rgba(100,150,220,0.06)', border: '0.5px solid rgba(100,150,220,0.2)', borderRadius: 5, fontSize: 12, color: 'rgba(100,150,220,0.9)' }}>
                          Proposed {new Date(booking.proposed_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long' })} · {formatTime12(booking.proposed_start_time)}–{formatTime12(booking.proposed_end_time)} — waiting on the client
                        </div>
                      )}
                      {booking.status === 'meeting_booked' && (
                        <div style={{ marginBottom: 10, padding: '10px 14px', background: 'rgba(160,100,220,0.06)', border: '0.5px solid rgba(160,100,220,0.2)', borderRadius: 5, fontSize: 12, color: 'rgba(160,100,220,0.9)' }}>
                          Meeting booked for {new Date(booking.proposed_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long' })} · {formatTime12(booking.proposed_start_time)}–{formatTime12(booking.proposed_end_time)} — confirm the shoot once you've spoken
                        </div>
                      )}
                      {booking.status === 'meeting_alt_requested' && (
                        <div style={{ marginBottom: 10, padding: '10px 14px', background: 'rgba(210,90,90,0.06)', border: '0.5px solid rgba(210,90,90,0.2)', borderRadius: 5, fontSize: 12, color: 'rgba(210,90,90,0.9)' }}>
                          Client asked for a different meeting time than {new Date(booking.proposed_date + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'long' })} at {formatTime12(booking.proposed_start_time)}
                          {booking.client_response_message && <div style={{ marginTop: 6, color: 'rgba(200,194,187,0.7)', fontStyle: 'italic' }}>"{booking.client_response_message}"</div>}
                        </div>
                      )}
                      {booking.status === 'alt_requested' && (
                        <div style={{ marginBottom: 10, padding: '10px 14px', background: 'rgba(210,90,90,0.06)', border: '0.5px solid rgba(210,90,90,0.2)', borderRadius: 5, fontSize: 12, color: 'rgba(210,90,90,0.9)' }}>
                          Client asked for a different time than {new Date(booking.proposed_date + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'long' })} at {formatTime12(booking.proposed_start_time)}
                          {booking.client_response_message && <div style={{ marginTop: 6, color: 'rgba(200,194,187,0.7)', fontStyle: 'italic' }}>"{booking.client_response_message}"</div>}
                        </div>
                      )}
                       <div className="ec-form-grid-3" style={{ display:'grid', gridTemplateColumns:'repeat(3,1fr)', gap:16, marginTop:12 }}>
                         <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Client</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.client_name || booking.client_email}</div></div>
                         <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Package</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.shoot_package || '-'}</div></div>
                         <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Deliverables</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.deliverables || '-'}</div></div>
                         <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Addons</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.addons || 'None'}</div></div>
                         <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Preferred date</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.preferred_date || 'TBC'}{booking.preferred_time ? ' at ' + formatTime12(booking.preferred_time) : ''}</div></div>
                         <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Total</div><div style={{ fontSize:12, color:'rgba(100,200,130,0.9)' }}>{booking.total || '-'}</div></div>
                         {booking.draft_due && <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Draft due</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.draft_due}</div></div>}
                         {booking.delivery_due && <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Delivery due</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.delivery_due}</div></div>}
                         {booking.property_live_date && <div><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Property goes live</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.property_live_date}</div></div>}
                         {booking.address && <div style={{ gridColumn:'span 3' }}><div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:4 }}>Address</div><div style={{ fontSize:12, color:'#C8C2BB' }}>{booking.address}</div></div>}
                       </div>
                       {booking.notes && (
                         <div style={{ marginTop:14, paddingTop:14, borderTop:'0.5px solid rgba(200,194,187,0.07)' }}>
                           <LabeledNotes text={booking.notes} />
                         </div>
                       )}
                       {booking.attachment_urls && booking.attachment_urls.length > 0 && (
                         <div style={{ marginTop:14, paddingTop:14, borderTop:'0.5px solid rgba(200,194,187,0.07)' }}>
                           <div style={{ fontSize:9, letterSpacing:'0.14em', textTransform:'uppercase', color:'rgba(200,194,187,0.35)', marginBottom:6 }}>Attachments</div>
                           <div style={{ display:'flex', flexDirection:'column', gap:6 }}>
                             {booking.attachment_urls.map((a: any, ai: number) => (
                               <a key={ai} href={a.url} target="_blank" rel="noopener noreferrer" style={{ fontSize:12, color:'rgba(100,150,220,0.9)', textDecoration:'none', display:'flex', alignItems:'center', gap:6 }}>
                                 <span>📎</span><span style={{ overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{a.name}</span>
                               </a>
                             ))}
                           </div>
                         </div>
                       )}
                      </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
                      {booking.status === 'confirmed' ? (
                        <>
                          <button disabled={finalizingBookingId === booking.id} onClick={() => finalizeBooking(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, background: finalizingBookingId === booking.id ? 'rgba(200,194,187,0.1)' : '#C8C2BB', color: finalizingBookingId === booking.id ? 'rgba(200,194,187,0.3)' : '#111', border: 'none', cursor: finalizingBookingId === booking.id ? 'not-allowed' : 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>{finalizingBookingId === booking.id ? 'Creating...' : 'Create project →'}</button>
                          <button onClick={() => declineBooking(booking.id)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.8)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Decline</button>
                        </>
                      ) : booking.status === 'date_proposed' ? (
                        <>
                          <button onClick={() => openProposeModal(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Change proposal</button>
                          <button onClick={() => declineBooking(booking.id)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.8)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Decline</button>
                        </>
                      ) : booking.status === 'alt_requested' ? (
                        <>
                          <button onClick={() => openProposeModal(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Propose new time</button>
                          <button onClick={() => declineBooking(booking.id)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.8)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Decline</button>
                        </>
                      ) : booking.status === 'meeting_booked' ? (
                        <>
                          <button onClick={() => openConfirmModal(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Confirm shoot</button>
                          <button onClick={() => openProposeModal(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Change meeting time</button>
                          <button onClick={() => declineBooking(booking.id)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.8)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Decline</button>
                        </>
                      ) : booking.status === 'meeting_alt_requested' ? (
                        <>
                          <button onClick={() => openProposeModal(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Propose new meeting time</button>
                          <button onClick={() => declineBooking(booking.id)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.8)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Decline</button>
                        </>
                      ) : (
                        <>
                          <button onClick={() => openProposeModal(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Propose date/time</button>
                          <button onClick={() => openConfirmModal(booking)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Confirm directly</button>
                          <button onClick={() => { setSelectedBooking(booking); setShootDate(''); setMeetingMode(true); setScheduleMonthOffset(0); setScheduleModal(true) }} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.35)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', cursor: 'pointer', fontFamily: 'inherit' }}>Book a meeting</button>
                          <button onClick={() => declineBooking(booking.id)} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.4)', color: 'rgba(210,90,90,0.8)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Decline</button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        {activeView === 'team' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div><div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Team & Time Tracking</div><div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>June 2026 · 4 team members · 94h logged this month</div></div>
              <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
            </div>
            <div style={{ padding: 28 }}>
              <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 10, marginBottom: 20 }}>
                {[['Total hours — Jun','94h'],['Shoot hours','52h'],['Edit hours','38h'],['Labour cost est.','$4,700']].map(([label, value]) => (
                  <div key={label} style={{ ...s.panel, padding: '14px 16px' }}><div style={{ fontSize: 10, color: 'rgba(200,194,187,0.4)', marginBottom: 6 }}>{label}</div><div style={{ fontSize: 22, fontWeight: 500, color: '#fff' }}>{value}</div></div>
                ))}
              </div>
              <div style={s.panel}>
                {[
                  { initials: 'JD', name: 'Jordan D. — Director / Shooter', meta: '5 projects · 35h shot · 0h edit', hours: '35h', pct: 88 },
                  { initials: 'SK', name: 'Sam K. — Shooter / Editor', meta: '4 projects · 18h shot · 10h edit', hours: '28h', pct: 70 },
                  { initials: 'MT', name: 'Mia T. — Editor', meta: '3 projects · 0h shot · 22h edit', hours: '22h', pct: 55 },
                ].map((t, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 18px', borderBottom: i < 2 ? '0.5px solid rgba(200,194,187,0.06)' : 'none' }}>
                    <div style={{ width: 36, height: 36, borderRadius: '50%', background: '#3D4756', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 500, flexShrink: 0 }}>{t.initials}</div>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{t.name}</div>
                      <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{t.meta}</div>
                      <div style={{ height: 3, background: 'rgba(200,194,187,0.07)', borderRadius: 2, marginTop: 6 }}><div style={{ height: '100%', width: `${t.pct}%`, background: '#C8C2BB', opacity: 0.45, borderRadius: 2 }} /></div>
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{t.hours}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ===== CHANGE REQUESTS (part of bookings view) ===== */}
        {activeView === 'bookings' && userRole === 'studio' && changeRequests.length > 0 && (
          <div style={{ padding: '0 28px 28px' }}>
            <div style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.28)', marginBottom: 12 }}>Client change requests</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {changeRequests.map((cr: any) => (
                <div key={cr.id} style={{ background: '#1A1F28', border: '0.5px solid rgba(160,100,220,0.25)', borderRadius: 7, padding: '18px 22px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB', marginBottom: 3 }}>{cr.project_title || 'Project'}</div>
                      <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{cr.client_name} · {new Date(cr.created_at).toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'})}</div>
                    </div>
                    <span style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '3px 8px', borderRadius: 2, background: 'rgba(210,90,90,0.15)', color: 'rgba(210,90,90,0.9)', border: '0.5px solid rgba(160,100,220,0.3)' }}>Change request</span>
                  </div>
                  <div style={{ fontSize: 13, color: 'rgba(200,194,187,0.7)', lineHeight: 1.7, background: 'rgba(210,90,90,0.05)', borderRadius: 5, padding: '10px 14px', marginBottom: 12, border: '0.5px solid rgba(160,100,220,0.1)' }}>{cr.message}</div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {cr.type === 'cancellation' ? (
                      <>
                        <button onClick={async () => { if (!(await confirmDialog('Accept cancellation and archive this project?'))) return; if (cr.project_id) await supabase.from('projects1').update({ archived: true }).eq('id', cr.project_id); await supabase.from('change_requests').update({ status: 'resolved' }).eq('id', cr.id); await supabase.from('notifications').insert([{ user_email: cr.client_email, type: 'cancellation_accepted', title: 'Booking cancelled', message: 'Your cancellation request for ' + cr.project_title + ' has been accepted.', project_id: cr.project_id, read: false }]); setChangeRequests((p) => p.filter((r) => r.id !== cr.id)); setChangeRequestCount((c) => c - 1) }} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, background: 'rgba(210,90,90,0.15)', color: 'rgba(210,90,90,0.9)', border: '0.5px solid rgba(210,90,90,0.3)', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Accept cancellation</button>
                        <button onClick={async () => { await supabase.from('change_requests').update({ status: 'resolved' }).eq('id', cr.id); await supabase.from('notifications').insert([{ user_email: cr.client_email, type: 'cancellation_declined', title: 'Cancellation declined', message: 'Your cancellation request for ' + cr.project_title + ' has been declined. Please contact us to discuss.', project_id: cr.project_id, read: false }]); setChangeRequests((p) => p.filter((r) => r.id !== cr.id)); setChangeRequestCount((c) => c - 1) }} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Decline</button>
                      </>
                    ) : (
                      <>
                        <button onClick={async () => { await supabase.from('change_requests').update({ status: 'resolved' }).eq('id', cr.id); setChangeRequests((p) => p.filter((r) => r.id !== cr.id)); setChangeRequestCount((c) => c - 1) }} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Mark resolved</button>
                        <button onClick={() => { setRespondingToCR(cr); setShootDate(''); setStartTime('08:00'); setEndTime('17:00'); setScheduleMonthOffset(0); setScheduleModal(true) }} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.3)', color: 'rgba(210,90,90,0.8)', background: 'rgba(210,90,90,0.06)', cursor: 'pointer', fontFamily: 'inherit' }}>Schedule new date</button>
                      </>
                    )}
                    {cr.project_id && <button onClick={() => router.push('/portal/studio/projects?open=' + cr.project_id)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>View project</button>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ===== REVISION REQUESTS ===== */}
        {activeView === 'revisions' && (() => {
          const grouped: Record<string, any[]> = {}
          videoFeedbackList.forEach((f: any) => {
            const key = f.project_id || 'unknown'
            if (!grouped[key]) grouped[key] = []
            grouped[key].push(f)
          })
          const groups = Object.entries(grouped).map(([projectId, items]) => ({
            project: dashProjects.find((p: any) => p.id === projectId),
            projectId,
            items: items.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()),
          }))
          return (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Revision Requests</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{videoFeedbackList.length} awaiting a response</div>
                </div>
                <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
              </div>
              <div style={{ padding: 28 }}>
                {groups.length === 0 ? (
                  <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 7, padding: '40px 28px', textAlign: 'center', color: 'rgba(200,194,187,0.3)', fontSize: 13 }}>No revision requests — all clear</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                    {groups.map(({ project, projectId, items }) => (
                      <div key={projectId} style={{ background: '#1A1F28', border: '0.5px solid rgba(210,175,80,0.2)', borderRadius: 7, overflow: 'hidden' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}>
                          <div>
                            <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{project?.title || 'Unknown project'}</div>
                            <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{project?.client}</div>
                          </div>
                          {project && <button onClick={() => router.push('/portal/studio/projects?open=' + project.id)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>View project →</button>}
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          {(() => {
                            // A client can queue up several timestamped notes on one
                            // clip and send them together — every row in that batch
                            // shares the exact same created_at, which is what's used
                            // here to recognise and group them as one change request
                            // instead of several unrelated-looking cards.
                            const batches: Record<string, any[]> = {}
                            items.forEach((f: any) => {
                              const key = `${f.file_id || 'general'}|${f.client_email}|${f.created_at}`
                              if (!batches[key]) batches[key] = []
                              batches[key].push(f)
                            })
                            const batchList = Object.values(batches)
                            return batchList.map((batch, i) => {
                              const first = batch[0]
                              const ids = batch.map((f: any) => f.id)
                              const groupKey = `${first.file_id}|${first.client_email}|${first.created_at}`
                              return (
                                <div key={groupKey} style={{ padding: '12px 18px', borderBottom: i < batchList.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none' }}>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                                    <div style={{ fontSize: 11, fontWeight: 500, color: '#C8C2BB' }}>
                                      {first.client_name || first.client_email}
                                      <span style={{ color: 'rgba(200,194,187,0.4)', fontWeight: 400 }}> · {first.file_name ? `${first.file_name}${batch.length > 1 ? ` · Change request — ${batch.length} items` : first.timestamp_seconds != null ? ' @ ' + Math.floor(first.timestamp_seconds / 60) + ':' + String(Math.floor(first.timestamp_seconds % 60)).padStart(2, '0') : ''}` : 'General project feedback'}</span>
                                    </div>
                                    <button onClick={() => resolveDashboardFeedbackGroup(ids)} style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '3px 8px', borderRadius: 3, border: '0.5px solid rgba(210,175,80,0.3)', color: 'rgba(210,175,80,0.9)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>{batch.length > 1 ? 'Mark all resolved' : 'Mark resolved'}</button>
                                  </div>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                    {batch.map((fb: any) => (
                                      <div key={fb.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                                        {batch.length > 1 && <span style={{ fontSize: 10, fontWeight: 700, color: '#C8C2BB', background: 'rgba(200,194,187,0.08)', borderRadius: 3, padding: '2px 6px', flexShrink: 0 }}>{Math.floor(fb.timestamp_seconds / 60)}:{String(Math.floor(fb.timestamp_seconds % 60)).padStart(2, '0')}</span>}
                                        <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.7)', lineHeight: 1.5 }}>{fb.message}</div>
                                      </div>
                                    ))}
                                  </div>
                                  {first.reply ? (
                                    <div style={{ marginTop: 8, paddingLeft: 10, borderLeft: '2px solid rgba(100,150,220,0.3)' }}>
                                      <div style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'rgba(100,150,220,0.8)', marginBottom: 2 }}>Your reply</div>
                                      <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.7)', lineHeight: 1.5 }}>{first.reply}</div>
                                    </div>
                                  ) : (
                                    <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                                      <input value={dashFeedbackReplyDrafts[groupKey] || ''} onChange={e => setDashFeedbackReplyDrafts(p => ({ ...p, [groupKey]: e.target.value }))} placeholder="Reply — e.g. received, we're working on this..." style={{ flex: 1, background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.1)', borderRadius: 4, padding: '7px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none' }} />
                                      <button disabled={sendingDashFeedbackReply === groupKey || !(dashFeedbackReplyDrafts[groupKey] || '').trim()} onClick={() => replyToDashboardFeedbackGroup(ids, groupKey)} style={{ fontSize: 9, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '3px 10px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.3)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', cursor: sendingDashFeedbackReply === groupKey || !(dashFeedbackReplyDrafts[groupKey] || '').trim() ? 'not-allowed' : 'pointer', fontFamily: 'inherit', flexShrink: 0, opacity: sendingDashFeedbackReply === groupKey || !(dashFeedbackReplyDrafts[groupKey] || '').trim() ? 0.5 : 1 }}>{sendingDashFeedbackReply === groupKey ? 'Sending...' : 'Reply'}</button>
                                    </div>
                                  )}
                                  <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.25)', marginTop: 4 }}>{new Date(first.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
                                </div>
                              )
                            })
                          })()}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )
        })()}

        {/* ===== EQUIPMENT ===== */}
        {activeView === 'equipment' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div><div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Equipment</div><div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>14 items tracked · 1 due for service</div></div>
              <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
            </div>
            <div style={{ padding: 28 }}>
              <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 10, marginBottom: 20 }}>
                {[['Total asset value','$68,400'],['Drones','2'],['Cameras','3'],['Lenses & accessories','9']].map(([label, value]) => (
                  <div key={label} style={{ ...s.panel, padding: '14px 16px' }}><div style={{ fontSize: 10, color: 'rgba(200,194,187,0.4)', marginBottom: 6 }}>{label}</div><div style={{ fontSize: 22, fontWeight: 500, color: '#fff' }}>{value}</div></div>
                ))}
              </div>
              <div style={s.panel}>
                {[
                  { name: 'Sony FX3 — Body #1', detail: 'Serial: FX3-00123 · Purchased Jan 2024', status: 'Operational', value: '$5,200' },
                  { name: 'Sony FX3 — Body #2', detail: 'Serial: FX3-00124 · Purchased Mar 2024', status: 'Operational', value: '$5,200' },
                  { name: 'DJI Mavic 3 Pro', detail: 'Serial: DJI-M3P-789 · Last service: Mar 2026', status: 'Service due', value: '$4,800' },
                  { name: 'DJI Air 3 — Backup', detail: 'Serial: DJI-A3-012 · Last service: May 2026', status: 'Operational', value: '$2,400' },
                ].map((eq, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 18px', borderBottom: i < 3 ? '0.5px solid rgba(200,194,187,0.06)' : 'none' }}>
                    <div style={{ flex: 1 }}><div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{eq.name}</div><div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{eq.detail}</div></div>
                    {pill(eq.status, eq.status === 'Operational' ? 'rgba(100,200,130,0.85)' : 'rgba(210,175,80,0.85)', eq.status === 'Operational' ? 'rgba(30,70,45,0.5)' : 'rgba(65,52,18,0.5)')}
                    <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.4)', minWidth: 50, textAlign: 'right' }}>{eq.value}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ===== FINANCE ===== */}
        {activeView === 'finance' && userRole === 'editor' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>P&L Overview</div>
              <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
            </div>
            <div style={{ padding: 28, textAlign: 'center', paddingTop: 80 }}>
              <div style={{ fontSize: 14, color: 'rgba(200,194,187,0.4)' }}>You don't have access to financial information.</div>
            </div>
          </div>
        )}
        {activeView === 'finance' && userRole === 'studio' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>P&L Overview</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: xeroStatus?.connected ? 'rgba(100,200,130,0.8)' : 'rgba(200,194,187,0.25)', boxShadow: xeroStatus?.connected ? '0 0 6px rgba(100,200,130,0.6)' : 'none' }} />
                    {xeroStatus?.connected ? `Live from Xero — ${xeroStatus.tenantName || 'connected org'}` : 'Not connected to Xero'}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {xeroStatus?.connected && (
                  <div style={{ position: 'relative' }}>
                    <button onClick={() => xeroOrgsOpen ? setXeroOrgsOpen(false) : loadXeroOrgs()} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(100,150,220,0.3)', color: 'rgba(100,150,220,0.9)', background: 'rgba(100,150,220,0.08)', cursor: 'pointer', fontFamily: 'inherit' }}>Switch organisation ▾</button>
                    {xeroOrgsOpen && (
                      <div style={{ position: 'absolute', top: '110%', right: 0, zIndex: 20, minWidth: 220, background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 5, padding: 6, boxShadow: '0 8px 24px rgba(0,0,0,0.4)' }}>
                        {xeroOrgs === null ? (
                          <div style={{ padding: '8px 10px', fontSize: 12, color: 'rgba(200,194,187,0.4)' }}>Loading...</div>
                        ) : xeroOrgs.length === 0 ? (
                          <div style={{ padding: '8px 10px', fontSize: 12, color: 'rgba(200,194,187,0.4)' }}>No organisations found</div>
                        ) : xeroOrgs.map(org => (
                          <button key={org.tenantId} disabled={switchingOrg} onClick={() => selectXeroOrg(org.tenantId)} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', borderRadius: 4, fontSize: 12, color: org.tenantName === xeroStatus.tenantName ? '#C8C2BB' : 'rgba(200,194,187,0.6)', background: org.tenantName === xeroStatus.tenantName ? 'rgba(100,150,220,0.12)' : 'transparent', border: 'none', cursor: switchingOrg ? 'not-allowed' : 'pointer', fontFamily: 'inherit' }}>
                            {org.tenantName === xeroStatus.tenantName ? '✓ ' : ''}{org.tenantName}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {xeroStatus?.connected && <button onClick={disconnectXero} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(210,90,90,0.3)', color: 'rgba(210,90,90,0.7)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Disconnect Xero</button>}
                <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
              </div>
            </div>
            {xeroStatus === null ? (
              <div style={{ padding: 28, textAlign: 'center', paddingTop: 80, color: 'rgba(200,194,187,0.4)', fontSize: 13 }}>Checking Xero connection...</div>
            ) : !xeroStatus?.connected ? (
              <div style={{ padding: 28, textAlign: 'center', paddingTop: 80 }}>
                <div style={{ fontSize: 14, color: xeroStatus?.staleConnection ? 'rgba(210,90,90,0.8)' : 'rgba(200,194,187,0.4)', marginBottom: 16 }}>
                  {xeroStatus?.staleConnection ? 'Xero has invalidated this connection — reconnect to resume syncing invoices and reports' : 'Connect Xero to see your real P&L here'}
                </div>
                <button onClick={() => connectXero()} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '9px 20px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Connect Xero →</button>
              </div>
            ) : pnlLoading || !pnl ? (
              <div style={{ padding: 28, textAlign: 'center', paddingTop: 80, color: 'rgba(200,194,187,0.4)', fontSize: 13 }}>Loading P&L from Xero...</div>
            ) : pnl.error ? (
              <div style={{ padding: 28, textAlign: 'center', paddingTop: 80, color: 'rgba(210,90,90,0.8)', fontSize: 13 }}>{pnl.error}</div>
            ) : (() => {
              const kpiCard = (bg: string, borderCol: string) => ({ background: `linear-gradient(135deg, ${bg} 0%, rgba(20,24,32,0.95) 100%)`, border: `0.5px solid ${borderCol}`, borderRadius: 10, padding: '16px 18px', position: 'relative' as const, overflow: 'hidden' as const })
              const glow = (color: string) => <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 1, background: `linear-gradient(90deg, transparent, ${color}, transparent)` }} />
              const unbilled = dashProjects.filter((p: any) => p.amount && !p.invoice_id)
              const unbilledTotal = unbilled.reduce((sum: number, p: any) => sum + (p.amount || 0), 0)
              const draftInvoiceItems = pnl.draftInvoices?.items || []
              const draftInvoiceTotal = pnl.draftInvoices?.draftTotal || 0
              // Not yet invoiced at all (unbilled) plus invoiced-but-still-draft
              // in Xero — both are real forecasted revenue that outstanding/
              // recognised-revenue figures elsewhere on this page don't count yet.
              const pipelineTotal = unbilledTotal + draftInvoiceTotal
              const margin = pnl.revenueTotal ? Math.round((pnl.netProfit / pnl.revenueTotal) * 100) : 0
              const outstandingItems = pnl.outstandingInvoices?.items || []
              const outstandingTotal = pnl.outstandingInvoices?.outstandingTotal || 0
              const overdueTotal = pnl.outstandingInvoices?.overdueTotal || 0
              const allPayments = pnl.recentPayments || []
              const recentPayments = allPayments.slice(0, 6)
              const periodLabel = (p: string | null) => ({ MONTHLY: 'monthly', '1MONTHLY': 'monthly', '2MONTHLY': '2-monthly', '6MONTHLY': '6-monthly', QUARTERLY1: 'quarterly', QUARTERLY2: 'quarterly', QUARTERLY3: 'quarterly', ANNUALLY: 'annual' } as Record<string, string>)[p || ''] || (p ? p.toLowerCase() : '')
              const sectionLabel = (text: string) => (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                  <span style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase' as const, color: 'rgba(200,194,187,0.35)' }}>{text}</span>
                </div>
              )

              return (
                <div style={{ padding: 28 }}>
                  {sectionLabel('Overview')}
                  <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12, marginBottom: 28 }}>
                    <div style={kpiCard('rgba(30,50,38,0.6)', 'rgba(100,200,130,0.2)')}>
                      {glow('rgba(100,200,130,0.5)')}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                        <span style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)' }}>YTD Revenue</span>
                      </div>
                      <div style={{ fontSize: 24, fontWeight: 600, color: '#fff' }}>${(pnl.revenueTotal || 0).toLocaleString()}</div>
                    </div>
                    <div style={kpiCard('rgba(50,30,30,0.6)', 'rgba(210,90,90,0.2)')}>
                      {glow('rgba(210,90,90,0.5)')}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                        <span style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)' }}>YTD Expenses</span>
                      </div>
                      <div style={{ fontSize: 24, fontWeight: 600, color: '#fff' }}>${(pnl.expensesTotal || 0).toLocaleString()}</div>
                    </div>
                    <div style={kpiCard('rgba(25,45,80,0.6)', 'rgba(100,150,220,0.2)')}>
                      {glow('rgba(100,150,220,0.5)')}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                        <span style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)' }}>Net Profit YTD</span>
                      </div>
                      <div style={{ fontSize: 24, fontWeight: 600, color: '#fff' }}>${(pnl.netProfit || 0).toLocaleString()}</div>
                      <div style={{ fontSize: 10, color: 'rgba(100,150,220,0.7)', marginTop: 4 }}>{margin}% margin</div>
                    </div>
                    <div style={kpiCard('rgba(65,52,18,0.6)', 'rgba(210,175,80,0.25)')}>
                      {glow('rgba(210,175,80,0.5)')}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                        <span style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(210,175,80,0.6)' }}>Forecasted Pipeline</span>
                      </div>
                      <div style={{ fontSize: 24, fontWeight: 600, color: 'rgba(210,175,80,0.95)' }}>${pipelineTotal.toLocaleString()}</div>
                      <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.3)', marginTop: 4 }}>{unbilled.length} not yet invoiced{draftInvoiceItems.length > 0 ? ` · ${draftInvoiceItems.length} draft in Xero` : ''}</div>
                    </div>
                  </div>

                  {(() => {
                    const monthlyAll = pnl.monthly || []
                    const thisMonth = monthlyAll[monthlyAll.length - 1]
                    // Xero's recognised revenue alone understates how close this month
                    // actually is to target — it only counts posted/sent invoices, not
                    // work currently in progress or sitting as an unsent Xero draft, both
                    // of which are already committed revenue in all but name.
                    const monthToDate = (thisMonth?.revenue || 0) + pipelineTotal
                    const monthlyTarget = weeklyTarget != null ? weeklyTarget * 4.345 : null
                    const now = new Date()
                    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
                    const daysLeft = daysInMonth - now.getDate()
                    const weeksLeft = Math.max(daysLeft / 7, 1 / 7)
                    const pctAchieved = monthlyTarget ? Math.round((monthToDate / monthlyTarget) * 100) : null
                    const remaining = monthlyTarget != null ? Math.max(0, monthlyTarget - monthToDate) : null
                    const requiredWeekly = remaining != null ? remaining / weeksLeft : null
                    return (
                      <div style={{ ...s.panel, padding: '16px 20px', marginBottom: 24 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: weeklyTarget != null && !editingTarget ? 12 : 0 }}>
                          <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Monthly revenue target</span>
                          {editingTarget ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>$</span>
                              <input autoFocus type="number" min="0" step="50" value={weeklyTargetDraft} onChange={e => setWeeklyTargetDraft(e.target.value)} placeholder="Weekly target" style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '6px 8px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: 100 }} />
                              <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>/ week</span>
                              <button disabled={savingTarget} onClick={saveWeeklyTarget} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: savingTarget ? 'not-allowed' : 'pointer', fontFamily: 'inherit' }}>{savingTarget ? 'Saving...' : 'Save'}</button>
                              <button onClick={() => setEditingTarget(false)} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.15)', color: 'rgba(200,194,187,0.4)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                              {weeklyTarget != null && <span style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>${weeklyTarget.toLocaleString()} / week · ~${Math.round(monthlyTarget || 0).toLocaleString()} / month</span>}
                              <button onClick={() => { setWeeklyTargetDraft(weeklyTarget != null ? String(weeklyTarget) : ''); setEditingTarget(true) }} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '5px 10px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.15)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>{weeklyTarget != null ? 'Edit' : '+ Set target'}</button>
                            </div>
                          )}
                        </div>
                        {weeklyTarget != null && !editingTarget && (
                          <>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
                              <span style={{ fontSize: 18, fontWeight: 600, color: '#fff' }}>${Math.round(monthToDate).toLocaleString()} <span style={{ fontSize: 12, fontWeight: 400, color: 'rgba(200,194,187,0.35)' }}>of ${Math.round(monthlyTarget || 0).toLocaleString()}</span></span>
                              <span style={{ fontSize: 13, fontWeight: 500, color: (pctAchieved || 0) >= 100 ? 'rgba(100,200,130,0.9)' : 'rgba(200,194,187,0.6)' }}>{pctAchieved}%</span>
                            </div>
                            <div style={{ height: 5, background: 'rgba(200,194,187,0.06)', borderRadius: 3, marginBottom: 8 }}>
                              <div style={{ height: '100%', width: `${Math.min(100, pctAchieved || 0)}%`, background: (pctAchieved || 0) >= 100 ? 'rgba(100,200,130,0.7)' : 'rgba(100,150,220,0.6)', borderRadius: 3 }} />
                            </div>
                            <div style={{ fontSize: 10.5, color: 'rgba(200,194,187,0.3)' }}>{daysLeft > 0 ? `Need ~$${Math.round(requiredWeekly || 0).toLocaleString()}/week for the rest of this month to hit target` : 'Month complete'}</div>
                            {pipelineTotal > 0 && <div style={{ fontSize: 10.5, color: 'rgba(210,175,80,0.7)', marginTop: 4 }}>Includes ${Math.round(pipelineTotal).toLocaleString()} from projects in progress and sent to invoicing, not yet recognised by Xero</div>}
                          </>
                        )}
                      </div>
                    )
                  })()}

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 10, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>Trends</span>
                    </div>
                    <div style={{ display: 'flex', gap: 3, background: 'rgba(200,194,187,0.05)', border: '0.5px solid rgba(200,194,187,0.1)', borderRadius: 6, padding: 3 }}>
                      {[3, 6, 12].map(m => (
                        <button key={m} onClick={() => setPnlMonths(m)} style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', padding: '6px 14px', borderRadius: 4, border: 'none', background: pnlMonths === m ? '#C8C2BB' : 'transparent', color: pnlMonths === m ? '#111' : 'rgba(200,194,187,0.4)', fontWeight: pnlMonths === m ? 600 : 400, cursor: 'pointer', fontFamily: 'inherit', transition: 'all 0.15s' }}>{m}mo</button>
                      ))}
                    </div>
                  </div>
                  <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 28, alignItems: 'start' }}>
                    {pnl.monthly && pnl.monthly.length > 0 && (() => {
                      const monthlyWindow = pnl.monthly.slice(-pnlMonths)
                      return (
                      <div style={s.panel}>
                        <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Monthly income</span>
                            {(() => {
                              const n = pnl.monthly.length
                              const thisM = pnl.monthly[n - 1], lastM = pnl.monthly[n - 2], lastYearM = n >= 13 ? pnl.monthly[0] : null
                              const last3 = pnl.monthly.slice(-3)
                              const avg3 = last3.length ? last3.reduce((s: number, m: any) => s + m.revenue, 0) / last3.length : 0
                              const pct = (a: number, b: number) => b ? Math.round(((a - b) / b) * 100) : null
                              const vsLast = lastM ? pct(thisM.revenue, lastM.revenue) : null
                              const vsYear = lastYearM ? pct(thisM.revenue, lastYearM.revenue) : null
                              return <span style={{ fontSize: 9.5, color: 'rgba(200,194,187,0.3)' }}>3mo avg ${Math.round(avg3).toLocaleString()}{vsLast !== null && <> · {vsLast >= 0 ? '+' : ''}{vsLast}% vs last mo</>}{vsYear !== null && <> · {vsYear >= 0 ? '+' : ''}{vsYear}% vs last yr</>}</span>
                            })()}
                          </div>
                        </div>
                        <div style={{ padding: '20px 20px 16px', display: 'flex', alignItems: 'flex-end', gap: 10, height: 160, borderBottom: '0.5px solid rgba(200,194,187,0.06)', margin: '0 4px' }}>
                          {(() => {
                            const max = Math.max(...monthlyWindow.map((m: any) => m.revenue), 1)
                            return monthlyWindow.map((m: any) => (
                              <div key={m.label} title={`$${m.revenue.toLocaleString()}`} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, height: '100%', justifyContent: 'flex-end' }}>
                                <div style={{ fontSize: 9, color: 'rgba(200,194,187,0.5)', whiteSpace: 'nowrap' }}>${m.revenue >= 1000 ? Math.round(m.revenue / 1000) + 'k' : m.revenue.toLocaleString()}</div>
                                <div style={{ width: '100%', maxWidth: 34, height: `${Math.max(3, (m.revenue / max) * 100)}%`, background: m.net >= 0 ? 'linear-gradient(180deg, rgba(100,200,130,0.75), rgba(100,200,130,0.35))' : 'linear-gradient(180deg, rgba(210,90,90,0.75), rgba(210,90,90,0.35))', borderRadius: '4px 4px 0 0' }} />
                              </div>
                            ))
                          })()}
                        </div>
                        <div style={{ display: 'flex', gap: 10, padding: '10px 20px 4px' }}>
                          {monthlyWindow.map((m: any) => (
                            <div key={m.label} style={{ flex: 1, textAlign: 'center', fontSize: 9, color: 'rgba(200,194,187,0.3)', letterSpacing: '0.03em', textTransform: 'uppercase' as const, whiteSpace: 'nowrap' as const }}>{m.label.split(' ')[0]}</div>
                          ))}
                        </div>
                        {draftInvoiceTotal > 0 && (
                          // Xero's P&L report only recognises posted/sent invoices — a
                          // draft genuinely isn't revenue yet, so this stays a separate
                          // caption rather than getting baked into the bars themselves.
                          <div style={{ padding: '0 20px 14px', fontSize: 10.5, color: 'rgba(210,175,80,0.75)' }}>+ ${draftInvoiceTotal.toLocaleString()} sitting in draft invoices — not yet reflected above</div>
                        )}
                      </div>
                      )
                    })() || (
                      <div style={{ ...s.panel, padding: '24px 18px', textAlign: 'center', fontSize: 12, color: 'rgba(200,194,187,0.3)' }}>Monthly income chart unavailable</div>
                    )}
                    {pnl.cashFlow && pnl.cashFlow.length > 0 ? (
                      <div style={s.panel}>
                        <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Cash in & out</span>
                          <div style={{ display: 'flex', gap: 12 }}>
                            <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 10, color: 'rgba(200,194,187,0.4)' }}><span style={{ width: 7, height: 7, borderRadius: '50%', background: 'rgba(100,200,130,0.6)' }} />In</span>
                            <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 10, color: 'rgba(200,194,187,0.4)' }}><span style={{ width: 7, height: 7, borderRadius: '50%', background: 'rgba(210,90,90,0.6)' }} />Out</span>
                          </div>
                        </div>
                        <div style={{ padding: '20px 20px 16px', display: 'flex', alignItems: 'flex-end', gap: 10, height: 160, borderBottom: '0.5px solid rgba(200,194,187,0.06)', margin: '0 4px' }}>
                          {(() => {
                            const max = Math.max(...pnl.cashFlow.flatMap((m: any) => [m.cashIn, m.cashOut]), 1)
                            return pnl.cashFlow.map((m: any) => (
                              <div key={m.label} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, height: '100%', justifyContent: 'flex-end' }}>
                                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: '100%' }} title={`In $${m.cashIn.toLocaleString()} / Out $${m.cashOut.toLocaleString()}`}>
                                  <div style={{ width: 13, height: `${Math.max(3, (m.cashIn / max) * 100)}%`, background: 'linear-gradient(180deg, rgba(100,200,130,0.75), rgba(100,200,130,0.35))', borderRadius: '3px 3px 0 0' }} />
                                  <div style={{ width: 13, height: `${Math.max(3, (m.cashOut / max) * 100)}%`, background: 'linear-gradient(180deg, rgba(210,90,90,0.75), rgba(210,90,90,0.35))', borderRadius: '3px 3px 0 0' }} />
                                </div>
                              </div>
                            ))
                          })()}
                        </div>
                        <div style={{ display: 'flex', gap: 10, padding: '10px 20px 4px' }}>
                          {pnl.cashFlow.map((m: any) => (
                            <div key={m.label} style={{ flex: 1, textAlign: 'center', fontSize: 9, color: 'rgba(200,194,187,0.3)', letterSpacing: '0.03em', textTransform: 'uppercase' as const, whiteSpace: 'nowrap' as const }}>{m.label.split(' ')[0]}</div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div style={{ ...s.panel, padding: '24px 18px', textAlign: 'center', fontSize: 12, color: 'rgba(200,194,187,0.3)' }}>Cash flow chart unavailable</div>
                    )}
                  </div>

                  {sectionLabel('Performance')}
                  {(() => {
                    // Every project sent to invoicing, not just the ones already
                    // paid — a draft or sent-awaiting-payment invoice is still a
                    // real shoot at a real price, and excluding those understated
                    // this average versus what's actually been quoted and billed.
                    const shotProjects = dashProjects.filter((p: any) => p.amount && p.invoice_id)
                    const avgPerShoot = shotProjects.length ? shotProjects.reduce((s: number, p: any) => s + p.amount, 0) / shotProjects.length : 0
                    const now = new Date()
                    const bookedWithin = (days: number) => {
                      const end = new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
                      return dashProjects.filter((p: any) => p.amount && p.shoot_date && new Date(p.shoot_date + 'T12:00:00') >= now && new Date(p.shoot_date + 'T12:00:00') <= end).reduce((s: number, p: any) => s + p.amount, 0)
                    }
                    // Completed months only — the last entry in pnl.monthly is the
                    // current, part-finished month, and 2 weeks of costs would drag
                    // the average down and understate break-even.
                    const monthlyWindow = (pnl.monthly || []).slice(0, -1).slice(-pnlMonths)
                    const avgMonthlyExpense = monthlyWindow.length ? monthlyWindow.reduce((s: number, m: any) => s + (m.revenue - m.net), 0) / monthlyWindow.length : 0
                    const byPackage: Record<string, number> = {}
                    dashProjects.forEach((p: any) => {
                      if (!p.amount) return
                      const m = /^PACKAGE:\s*(.+)$/m.exec(p.deliverables || '')
                      const pkg = m ? m[1].trim() : null
                      if (pkg) byPackage[pkg] = (byPackage[pkg] || 0) + p.amount
                    })
                    // Real Xero invoices, not the portal's own booked/quoted amount — what
                    // was actually billed can drift from what was originally quoted.
                    const topClients: [string, number][] = (pnl.revenueByClient || []).slice(0, 5).map((r: any) => [r.label, r.amount])
                    const topPackages = Object.entries(byPackage).sort((a, b) => b[1] - a[1]).slice(0, 5)
                    const kpi = (label: string, value: string, sub: string) => (
                      <div style={kpiCard('rgba(25,30,40,0.6)', 'rgba(200,194,187,0.12)')}>
                        {glow('rgba(200,194,187,0.3)')}
                        <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 10 }}>{label}</div>
                        <div style={{ fontSize: 22, fontWeight: 600, color: '#fff' }}>{value}</div>
                        <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.3)', marginTop: 4 }}>{sub}</div>
                      </div>
                    )
                    const listPanel = (title: string, rows: [string, number][], total: number) => (
                      <div style={s.panel}>
                        <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}><span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>{title}</span></div>
                        {rows.length === 0 ? (
                          <div style={{ padding: '14px 18px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>Not enough data yet</div>
                        ) : rows.map(([label, amount]) => (
                          <div key={label} style={{ padding: '10px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}><div style={{ fontSize: 12, color: '#C8C2BB' }}>{label}</div><div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>${amount.toLocaleString()}</div></div>
                            <div style={{ height: 3, background: 'rgba(200,194,187,0.06)', borderRadius: 2 }}><div style={{ height: '100%', width: `${total ? Math.min(100, (amount / total) * 100) : 0}%`, background: 'rgba(100,150,220,0.5)', borderRadius: 2 }} /></div>
                          </div>
                        ))}
                      </div>
                    )
                    const clientTotal = (pnl.revenueByClient || []).reduce((s: number, r: any) => s + r.amount, 0)
                    const packageTotal = Object.values(byPackage).reduce((a, b) => a + b, 0)

                    // Turnaround: booking confirmed (moved from Enquiry into Pre-Production,
                    // i.e. awaiting shoot) to actual delivery — not shoot day to delivery.
                    // The client's clock starts the moment they lock in the booking, not the
                    // shoot day itself, so this is the wait they actually feel — and not the
                    // target delivery_due, only projects genuinely delivered.
                    const turnarounds = dashProjects
                      .filter((p: any) => p.confirmed_at && p.delivered_at)
                      .map((p: any) => (new Date(p.delivered_at).getTime() - new Date(p.confirmed_at).getTime()) / (1000 * 60 * 60 * 24))
                      .filter((d: number) => d >= 0)
                    const avgTurnaround = turnarounds.length ? turnarounds.reduce((a: number, b: number) => a + b, 0) / turnarounds.length : null

                    // Repeat clients: how many distinct clients have booked more than once —
                    // a direct read on retention, which matters more for an agency than any
                    // single project's value.
                    const clientProjectCounts = Object.values(dashProjects.reduce((acc: Record<string, number>, p: any) => {
                      if (p.client) acc[p.client] = (acc[p.client] || 0) + 1
                      return acc
                    }, {}))
                    const repeatRate = clientProjectCounts.length ? Math.round((clientProjectCounts.filter((c: any) => c > 1).length / clientProjectCounts.length) * 100) : null

                    // Days to get paid: issue date to FullyPaidOnDate on real Xero invoices —
                    // how long cash actually takes to land once billed.
                    const paySpans = allPayments
                      .filter((p: any) => p.issueDate && p.paidDate)
                      .map((p: any) => (new Date(p.paidDate).getTime() - new Date(p.issueDate).getTime()) / (1000 * 60 * 60 * 24))
                      .filter((d: number) => d >= 0)
                    const avgDaysToPay = paySpans.length ? paySpans.reduce((a: number, b: number) => a + b, 0) / paySpans.length : null

                    return (
                      <>
                        <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12, marginBottom: 14 }}>
                          {kpi('Avg revenue / shoot', `$${Math.round(avgPerShoot).toLocaleString()}`, `${shotProjects.length} shoot${shotProjects.length !== 1 ? 's' : ''} on record`)}
                          {kpi('Booked, next 30 days', `$${Math.round(bookedWithin(30)).toLocaleString()}`, 'Confirmed shoots')}
                          {kpi('Booked, next 90 days', `$${Math.round(bookedWithin(90)).toLocaleString()}`, 'Confirmed shoots')}
                          {kpi('Break-even / month', `$${Math.round(avgMonthlyExpense).toLocaleString()}`, monthlyWindow.length ? `Avg. costs, ${monthlyWindow[0].label.split(' ')[0]}–${monthlyWindow[monthlyWindow.length - 1].label.split(' ')[0]} (last ${monthlyWindow.length} full mo)` : 'No completed months yet')}
                        </div>
                        <div className="ec-form-grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12, marginBottom: 14 }}>
                          {kpi('Avg turnaround', avgTurnaround != null ? `${avgTurnaround.toFixed(1)}d` : '—', avgTurnaround != null ? `Booking confirmed to delivery · ${turnarounds.length} project${turnarounds.length !== 1 ? 's' : ''}` : 'Not enough delivered projects yet')}
                          {kpi('Repeat clients', repeatRate != null ? `${repeatRate}%` : '—', repeatRate != null ? `Of ${clientProjectCounts.length} client${clientProjectCounts.length !== 1 ? 's' : ''} booked more than once` : 'Not enough data yet')}
                          {kpi('Avg days to get paid', avgDaysToPay != null ? `${avgDaysToPay.toFixed(1)}d` : '—', avgDaysToPay != null ? `Invoice to payment · ${paySpans.length} invoice${paySpans.length !== 1 ? 's' : ''}` : 'No paid invoices with dates yet')}
                          {kpi('Hours logged this month', monthlyHours != null ? `${monthlyHours.toFixed(1)}h` : '—', 'Across the whole team')}
                        </div>
                        <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 28, alignItems: 'start' }}>
                          {listPanel('Revenue by client (Xero, YTD)', topClients, clientTotal)}
                          {listPanel('Revenue by package', topPackages, packageTotal)}
                        </div>
                      </>
                    )
                  })()}

                  {sectionLabel('Xero P&L breakdown')}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 14 }}>
                    <div style={s.panel}>
                      <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}><span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Revenue</span></div>
                      {(pnl.revenueBreakdown || []).map((row: any) => (
                        <div key={row.label} style={{ padding: '10px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}><div style={{ fontSize: 12, color: '#C8C2BB' }}>{row.label}</div><div style={{ fontSize: 13, fontWeight: 500, color: 'rgba(100,200,130,0.85)' }}>${row.amount.toLocaleString()}</div></div>
                          <div style={{ height: 3, background: 'rgba(200,194,187,0.06)', borderRadius: 2 }}><div style={{ height: '100%', width: `${pnl.revenueTotal ? Math.min(100, (row.amount / pnl.revenueTotal) * 100) : 0}%`, background: 'rgba(100,200,130,0.5)', borderRadius: 2 }} /></div>
                        </div>
                      ))}
                      {(pnl.revenueBreakdown || []).length === 0 && <div style={{ padding: '10px 18px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>No revenue lines this period</div>}
                      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '10px 18px', background: 'rgba(61,71,86,0.15)' }}><div style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Total revenue</div><div style={{ fontSize: 15, fontWeight: 500, color: 'rgba(100,200,130,0.85)' }}>${(pnl.revenueTotal || 0).toLocaleString()}</div></div>
                    </div>
                    <div style={s.panel}>
                      <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}><span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Expenses</span></div>
                      {(() => {
                        const rows = pnl.expensesBreakdown || []
                        const visible = expensesExpanded ? rows : rows.slice(0, 4)
                        return (
                          <>
                            {visible.map((row: any) => (
                              <div key={row.label} style={{ padding: '10px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}><div style={{ fontSize: 12, color: '#C8C2BB' }}>{row.label}</div><div style={{ fontSize: 13, color: 'rgba(210,90,90,0.85)' }}>−${row.amount.toLocaleString()}</div></div>
                                <div style={{ height: 3, background: 'rgba(200,194,187,0.06)', borderRadius: 2 }}><div style={{ height: '100%', width: `${pnl.expensesTotal ? Math.min(100, (row.amount / pnl.expensesTotal) * 100) : 0}%`, background: 'rgba(210,90,90,0.5)', borderRadius: 2 }} /></div>
                              </div>
                            ))}
                            {rows.length === 0 && <div style={{ padding: '10px 18px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>No expense lines this period</div>}
                            {rows.length > 4 && (
                              <button onClick={() => setExpensesExpanded(e => !e)} style={{ width: '100%', textAlign: 'center', padding: '8px 18px', fontSize: 11, color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', borderBottom: '0.5px solid rgba(200,194,187,0.06)', cursor: 'pointer', fontFamily: 'inherit' }}>{expensesExpanded ? 'Show less' : `Show all (${rows.length})`}</button>
                            )}
                          </>
                        )
                      })()}
                      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '10px 18px', background: 'rgba(61,71,86,0.15)' }}><div style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Total expenses</div><div style={{ fontSize: 15, fontWeight: 500, color: 'rgba(210,90,90,0.85)' }}>−${(pnl.expensesTotal || 0).toLocaleString()}</div></div>
                    </div>
                  </div>
                  <div style={{ background: 'linear-gradient(135deg, rgba(30,50,38,0.5) 0%, rgba(20,24,32,0.95) 100%)', border: '0.5px solid rgba(100,200,130,0.25)', borderRadius: 10, padding: '20px 24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 28, position: 'relative', overflow: 'hidden' }}>
                    <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 1, background: 'linear-gradient(90deg, transparent, rgba(100,200,130,0.5), transparent)' }} />
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>Net profit</div>
                      <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 2 }}>{pnl.reportDate ? `As of ${pnl.reportDate}` : ''} · {margin}% margin</div>
                    </div>
                    <div style={{ fontSize: 30, fontWeight: 600, color: 'rgba(100,200,130,0.9)' }}>${(pnl.netProfit || 0).toLocaleString()}</div>
                  </div>

                  {sectionLabel('GST')}
                  {gstLoading || !gst ? (
                    <div style={{ ...s.panel, padding: '24px 18px', textAlign: 'center', fontSize: 12, color: 'rgba(200,194,187,0.3)', marginBottom: 28 }}>Loading GST info...</div>
                  ) : (
                    <div style={{ marginBottom: 28 }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                        <div style={s.panel}>
                          <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Filing schedule</span>
                            <span style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{gst.salesTaxBasis ? gst.salesTaxBasis.toLowerCase() + ' basis' : ''}{gst.salesTaxPeriod ? ` · ${periodLabel(gst.salesTaxPeriod)}` : ''}</span>
                          </div>
                          {(gst.periods || []).map((p: any) => {
                            // Xero's public API has no "was this filed" signal, so a past due
                            // date alone can't honestly be called overdue — only the single
                            // most recent past period (status 'overdue') gets flagged; anything
                            // older is shown as settled history ('filed'), not a false alarm.
                            const urgent = p.status === 'overdue'
                            const statusLabel = p.status === 'upcoming' ? 'In progress' : p.status === 'overdue' ? 'Check it\'s filed' : p.status === 'filing_window' ? 'Filing window' : 'Filed'
                            return (
                              <div key={p.end} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '11px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                                <div>
                                  <div style={{ fontSize: 12, color: '#C8C2BB' }}>{new Date(p.start + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} – {new Date(p.end + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}</div>
                                  <div style={{ fontSize: 10, color: urgent ? 'rgba(210,175,80,0.8)' : 'rgba(200,194,187,0.35)', marginTop: 2 }}>{statusLabel}</div>
                                </div>
                                <div style={{ textAlign: 'right' }}>
                                  <div style={{ fontSize: 12, color: urgent ? 'rgba(210,175,80,0.9)' : 'rgba(200,194,187,0.6)' }}>Due {new Date(p.dueDate + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}</div>
                                  <div style={{ fontSize: 10, color: urgent ? 'rgba(210,175,80,0.7)' : 'rgba(200,194,187,0.3)', marginTop: 2 }}>{p.status === 'upcoming' ? `${p.daysUntilDue}d` : p.status === 'filed' ? 'Past period' : p.daysUntilDue >= 0 ? `${p.daysUntilDue}d left` : `${Math.abs(p.daysUntilDue)}d past due`}</div>
                                </div>
                              </div>
                            )
                          })}
                          <div style={{ padding: '8px 18px', fontSize: 9.5, color: 'rgba(200,194,187,0.25)' }}>Period dates assume a standard filing stagger — confirm against myIR.</div>
                        </div>
                      </div>
                    </div>
                  )}

                  {sectionLabel('Cash flow forecast')}
                  {cashflowLoading || !cashflow ? (
                    <div style={{ ...s.panel, padding: '24px 18px', textAlign: 'center', fontSize: 12, color: 'rgba(200,194,187,0.3)', marginBottom: 28 }}>Loading cash flow forecast...</div>
                  ) : (() => {
                    const weeks = cashflow.weeks || []
                    // Xero only knows about money once it's been invoiced — a confirmed
                    // booking sitting in the portal with no invoice yet is real future
                    // cash Xero can't see at all. Bucketed by delivery date (falling back
                    // to shoot date) so it lands in the week it would plausibly get billed.
                    const unbilled = dashProjects.filter((p: any) => p.amount && !p.invoice_id)
                    const bookedByWeek = weeks.map((w: any) => {
                      const start = new Date(w.weekStart + 'T00:00:00')
                      const end = new Date(w.weekEnd + 'T23:59:59')
                      return unbilled.filter((p: any) => {
                        const dateStr = p.delivery_due || p.shoot_date
                        if (!dateStr) return false
                        const d = new Date(dateStr + 'T12:00:00')
                        return d >= start && d <= end
                      }).reduce((s: number, p: any) => s + p.amount, 0)
                    })

                    // Recurring costs — rent, wages, subscriptions, insurance etc — mostly
                    // never pass through Xero's Bills/ACCPAY module at all (paid by direct
                    // debit/payroll, coded straight to an expense account on bank
                    // reconciliation), which is exactly why "expected out" didn't line up
                    // when it only counted outstanding bills. A trailing 6-month average of
                    // real Xero P&L expenses — independent of the Trends 3/6/12mo toggle, so
                    // this baseline doesn't shift just because someone clicked that elsewhere
                    // — turned into a fortnightly figure is a much closer approximation of
                    // what actually goes out most fortnights.
                    // Last 6 COMPLETED months (the final entry is the part-finished current month).
                    const baselineWindow = (pnl.monthly || []).slice(0, -1).slice(-6)
                    const avgMonthlyRevenue = baselineWindow.length ? baselineWindow.reduce((s: number, m: any) => s + m.revenue, 0) / baselineWindow.length : 0
                    const avgMonthlyExpense = baselineWindow.length ? baselineWindow.reduce((s: number, m: any) => s + (m.revenue - m.net), 0) / baselineWindow.length : 0
                    const FORTNIGHTS_PER_MONTH = 30.44 / 14
                    const fortnightlyRecurringExpense = avgMonthlyExpense / FORTNIGHTS_PER_MONTH

                    // GST at NZ's 15% rate on net (revenue − expenses) for the filing
                    // period that's due, rather than a figure parsed out of a Xero report
                    // whose exact layout for this org was never confirmed — mechanically
                    // grounded in the same P&L data as everything else on this page.
                    const GST_PERIOD_MONTHS_MAP: Record<string, number> = { MONTHLY: 1, '1MONTHLY': 1, '2MONTHLY': 2, '6MONTHLY': 6, QUARTERLY1: 3, QUARTERLY2: 3, QUARTERLY3: 3, ANNUALLY: 12 }
                    const gstPeriodMonths = (gst?.salesTaxPeriod && GST_PERIOD_MONTHS_MAP[gst.salesTaxPeriod]) || 2
                    const gstForPeriod = 0.15 * gstPeriodMonths * (avgMonthlyRevenue - avgMonthlyExpense)

                    let running = cashflow.hasBalance ? (weeks[0]?.opening ?? 0) : 0
                    const merged = weeks.map((w: any, i: number) => {
                      const booked = bookedByWeek[i] || 0
                      const expectedOut = w.expectedOut + fortnightlyRecurringExpense
                      const gstAmount = w.gstPeriodDue ? gstForPeriod : 0
                      const opening = running
                      const closing = opening + w.expectedIn + (w.expectedInDraft || 0) + booked - expectedOut - gstAmount
                      running = closing
                      return { ...w, booked, expectedOut, gstAmount, opening, closing }
                    })
                    return (
                    <div style={{ marginBottom: 28 }}>
                      {cashflow.needsReconnect && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, background: 'rgba(210,175,80,0.08)', border: '0.5px solid rgba(210,175,80,0.25)', borderRadius: 7, padding: '12px 16px', marginBottom: 14 }}>
                          <div style={{ fontSize: 12, color: 'rgba(210,175,80,0.9)' }}>Reconnect Xero to include your real bank balance — without it this only shows projected money in/out, not running balances.</div>
                          <button onClick={() => connectXero()} style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 4, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit', whiteSpace: 'nowrap' }}>Reconnect →</button>
                        </div>
                      )}
                      <div style={{ ...s.panel, overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 980 }}>
                          <thead>
                            <tr>
                              {['Fortnight', cashflow.hasBalance ? 'Opening' : null, 'Invoiced in (Xero)', 'Draft invoices (Xero)', 'Booked (not yet invoiced)', 'Expected out', 'GST (15%)', cashflow.hasBalance ? 'Closing' : null].filter(Boolean).map(h => (
                                <th key={h as string} style={{ fontSize: 9, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.3)', padding: '10px 14px', textAlign: h === 'Fortnight' ? 'left' : 'right', borderBottom: '0.5px solid rgba(200,194,187,0.09)', fontWeight: 400, whiteSpace: 'nowrap' }}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {merged.map((w: any, i: number) => (
                              <tr key={w.weekStart}>
                                <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: 'rgba(200,194,187,0.6)', whiteSpace: 'nowrap' }}>{new Date(w.weekStart + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} – {new Date(w.weekEnd + 'T12:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}{i === 0 ? ' (this fortnight)' : ''}</td>
                                {cashflow.hasBalance && <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: '#C8C2BB', textAlign: 'right' }}>${Math.round(w.opening).toLocaleString()}</td>}
                                <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: 'rgba(100,200,130,0.85)', textAlign: 'right' }}>{w.expectedIn ? '+$' + Math.round(w.expectedIn).toLocaleString() : '—'}</td>
                                <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: w.expectedInDraft ? 'rgba(210,175,80,0.85)' : 'rgba(200,194,187,0.25)', textAlign: 'right' }}>{w.expectedInDraft ? '+$' + Math.round(w.expectedInDraft).toLocaleString() : '—'}</td>
                                <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: w.booked ? 'rgba(100,150,220,0.85)' : 'rgba(200,194,187,0.25)', textAlign: 'right' }}>{w.booked ? '+$' + Math.round(w.booked).toLocaleString() : '—'}</td>
                                <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: 'rgba(210,90,90,0.85)', textAlign: 'right' }}>{w.expectedOut ? '−$' + Math.round(w.expectedOut).toLocaleString() : '—'}</td>
                                <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, color: w.gstAmount ? 'rgba(210,175,80,0.85)' : 'rgba(200,194,187,0.25)', textAlign: 'right' }}>{w.gstAmount ? (w.gstAmount > 0 ? '−' : '+') + '$' + Math.round(Math.abs(w.gstAmount)).toLocaleString() + ' (est.)' : '—'}</td>
                                {cashflow.hasBalance && <td style={{ padding: '9px 14px', borderBottom: '0.5px solid rgba(200,194,187,0.06)', fontSize: 12, fontWeight: 500, color: w.closing < 0 ? 'rgba(210,90,90,0.95)' : '#fff', textAlign: 'right' }}>${Math.round(w.closing).toLocaleString()}</td>}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        <div style={{ padding: '10px 14px', fontSize: 9.5, color: 'rgba(200,194,187,0.25)', borderTop: '0.5px solid rgba(200,194,187,0.06)' }}>
                          Bucketed fortnightly, not weekly, since most clients pay on the 20th of the month. "Invoiced in" is real outstanding Xero invoices, assumed paid on their due date — an already-overdue invoice is re-dated to issue date + your average days-to-pay (from real paid invoices) instead of being dropped from the forecast entirely. "Draft invoices" are sitting in Xero but not yet sent/approved — bucketed by due date if set, otherwise issue date, so treat this column as lower-confidence than "Invoiced in". "Booked" is confirmed portal work with no invoice yet (by delivery/shoot date) — money not yet billed, so its timing is a rougher guess. "Expected out" is outstanding Xero bills plus a fortnightly estimate (trailing 6mo average ÷ 2.17) for recurring costs like rent, wages and subscriptions, which mostly don't pass through Xero's Bills module at all. GST is 15% of (revenue − expenses) for the period that's due, from the same P&L figures. Doesn't include income tax, which isn't tracked here. Treat as a guide, not a guarantee.
                        </div>
                      </div>
                    </div>
                    )
                  })()}

                  {sectionLabel('Invoicing')}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <div style={s.panel}>
                      <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Outstanding invoices</span>
                          <span style={{ fontSize: 12, fontWeight: 500, color: 'rgba(210,175,80,0.9)' }}>${outstandingTotal.toLocaleString()}</span>
                        </div>
                        {overdueTotal > 0 && <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10, color: 'rgba(210,90,90,0.9)', background: 'rgba(210,90,90,0.1)', border: '0.5px solid rgba(210,90,90,0.25)', borderRadius: 3, padding: '2px 8px', marginTop: 8 }}>⚠ ${overdueTotal.toLocaleString()} overdue</div>}
                      </div>
                      {outstandingItems.length === 0 ? (
                        <div style={{ padding: '14px 18px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>Nothing outstanding</div>
                      ) : (outstandingInvoicesExpanded ? outstandingItems : outstandingItems.slice(0, 4)).map((inv: any) => (
                        <div key={inv.invoiceId} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                          <div style={{ width: 28, height: 28, borderRadius: '50%', background: inv.overdue ? 'rgba(210,90,90,0.12)' : 'rgba(210,175,80,0.12)', color: inv.overdue ? 'rgba(210,90,90,0.9)' : 'rgba(210,175,80,0.9)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 600, flexShrink: 0 }}>{(inv.contact || '?').charAt(0).toUpperCase()}</div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 12, color: '#C8C2BB', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{inv.contact}{inv.invoiceNumber ? ' · ' + inv.invoiceNumber : ''}</div>
                            <div style={{ fontSize: 10, color: inv.overdue ? 'rgba(210,90,90,0.8)' : 'rgba(200,194,187,0.35)' }}>{inv.overdue ? 'Overdue — ' : 'Due '}{inv.dueDate ? new Date(inv.dueDate).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) : '—'}</div>
                          </div>
                          <div style={{ fontSize: 13, fontWeight: 500, color: inv.overdue ? 'rgba(210,90,90,0.9)' : 'rgba(210,175,80,0.85)', whiteSpace: 'nowrap' }}>${inv.amountDue.toLocaleString()}</div>
                        </div>
                      ))}
                      {outstandingItems.length > 4 && (
                        <button onClick={() => setOutstandingInvoicesExpanded(e => !e)} style={{ width: '100%', textAlign: 'center', padding: '8px 18px', fontSize: 11, color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>{outstandingInvoicesExpanded ? 'Show less' : `Show all (${outstandingItems.length})`}</button>
                      )}
                    </div>
                    <div style={s.panel}>
                      <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Draft invoices</span>
                          <span style={{ fontSize: 12, fontWeight: 500, color: 'rgba(210,175,80,0.9)' }}>${draftInvoiceTotal.toLocaleString()}</span>
                        </div>
                      </div>
                      {draftInvoiceItems.length === 0 ? (
                        <div style={{ padding: '14px 18px', fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>No drafts sitting in Xero</div>
                      ) : (draftInvoicesExpanded ? draftInvoiceItems : draftInvoiceItems.slice(0, 4)).map((inv: any) => (
                        <div key={inv.invoiceId} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                          <div style={{ width: 28, height: 28, borderRadius: '50%', background: 'rgba(210,175,80,0.12)', color: 'rgba(210,175,80,0.9)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 600, flexShrink: 0 }}>{(inv.contact || '?').charAt(0).toUpperCase()}</div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 12, color: '#C8C2BB', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{inv.contact}{inv.invoiceNumber ? ' · ' + inv.invoiceNumber : ''}</div>
                            <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>{inv.dueDate ? 'Due ' + new Date(inv.dueDate).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) : inv.issueDate ? 'Issued ' + new Date(inv.issueDate).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) : 'No date set'}</div>
                          </div>
                          <div style={{ fontSize: 13, fontWeight: 500, color: 'rgba(210,175,80,0.85)', whiteSpace: 'nowrap' }}>${inv.total.toLocaleString()}</div>
                        </div>
                      ))}
                      {draftInvoiceItems.length > 4 && (
                        <button onClick={() => setDraftInvoicesExpanded(e => !e)} style={{ width: '100%', textAlign: 'center', padding: '8px 18px', fontSize: 11, color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>{draftInvoicesExpanded ? 'Show less' : `Show all (${draftInvoiceItems.length})`}</button>
                      )}
                    </div>
                    <div style={s.panel}>
                      <div style={{ padding: '14px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.09)' }}><span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>Recent payments</span></div>
                      {recentPayments.length === 0 ? (
                        <div style={{ padding: '14px 18px', fontSize: 12, color: pnl.recentPaymentsError ? 'rgba(210,90,90,0.7)' : 'rgba(200,194,187,0.25)' }}>{pnl.recentPaymentsError ? `Couldn't load payments: ${pnl.recentPaymentsError}` : 'No invoices marked paid in Xero'}</div>
                      ) : recentPayments.map((inv: any) => (
                        <div key={inv.invoiceId} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 18px', borderBottom: '0.5px solid rgba(200,194,187,0.06)' }}>
                          <div style={{ width: 28, height: 28, borderRadius: '50%', background: 'rgba(100,200,130,0.12)', color: 'rgba(100,200,130,0.9)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 600, flexShrink: 0 }}>{(inv.contact || '?').charAt(0).toUpperCase()}</div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 12, color: '#C8C2BB', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{inv.contact}{inv.invoiceNumber ? ' · ' + inv.invoiceNumber : ''}</div>
                            <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.35)' }}>Paid {inv.paidDate ? new Date(inv.paidDate).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) : '—'}</div>
                          </div>
                          <div style={{ fontSize: 13, fontWeight: 500, color: 'rgba(100,200,130,0.85)', whiteSpace: 'nowrap' }}>${(inv.amount || 0).toLocaleString()}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )
            })()}
          </div>
        )}

        {/* ===== PITCH DECKS ===== */}
        {activeView === 'pitches' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 28px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', background: '#14181F' }}>
              <div><div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>Pitch Decks</div><div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>Create AI-drafted proposals and send to clients for review</div></div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button onClick={() => setActiveView('dashboard')} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>← Dashboard</button>
                <button style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '7px 14px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>+ New deck</button>
              </div>
            </div>
            <div style={{ padding: 28 }}>
              <div style={s.panel}>
                {[
                  { title: 'Orchard Lane — Social Content Campaign', client: 'Blackwell Properties', meta: 'Created 13 Jun 2026 · 5 sections', status: 'Awaiting review', sc: 'rgba(100,150,220,0.85)', sb: 'rgba(25,45,80,0.5)' },
                  { title: '14 Clifton Rd — Property Film & Photography', client: 'Blackwell Properties', meta: 'Sent 2 May 2026 · Accepted 4 May', status: 'Accepted', sc: 'rgba(100,200,130,0.85)', sb: 'rgba(30,70,45,0.5)' },
                  { title: 'Black Barn — Season Brand Film 2026', client: 'Black Barn Retreats', meta: 'Sent 28 Apr 2026 · Accepted 1 May', status: 'Accepted', sc: 'rgba(100,200,130,0.85)', sb: 'rgba(30,70,45,0.5)' },
                  { title: 'Ray White Napier — Quarterly Property Package', client: 'Ray White Napier', meta: 'Draft · Not sent', status: 'Draft', sc: 'rgba(200,194,187,0.6)', sb: 'rgba(200,194,187,0.1)' },
                ].map((deck, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '13px 18px', borderBottom: i < 3 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: 'pointer' }}>
                    <div style={{ width: 48, height: 34, borderRadius: 3, background: '#3D4756', border: '0.5px solid rgba(200,194,187,0.09)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, fontSize: 16 }}>▤</div>
                    <div style={{ flex: 1 }}><div style={{ fontSize: 13, fontWeight: 500, color: '#C8C2BB' }}>{deck.title}</div><div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{deck.client} · {deck.meta}</div></div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                      {pill(deck.status, deck.sc, deck.sb)}
                      <button style={{ fontSize: 10, padding: '5px 10px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Edit</button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

      </div>

      {/* SCHEDULE MODAL */}
      {scheduleModal && (selectedBooking || respondingToCR) && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, padding: 28, width: 480, maxWidth: '95vw' }}>
            <div style={{ fontSize: 14, fontWeight: 500, color: '#fff', marginBottom: 6 }}>{respondingToCR ? 'Reschedule shoot' : meetingMode ? 'Book a meeting' : 'Schedule shoot'}</div>
            <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.4)', marginBottom: 20, lineHeight: 1.6 }}>
              {respondingToCR ? (respondingToCR.project_title + ' · ' + respondingToCR.client_name) : (selectedBooking?.address || selectedBooking?.shoot_package) + ' · ' + (selectedBooking?.client_name || selectedBooking?.client_email)}
            </div>

            {/* The client's originally-requested date, shown as fixed text
                (not just a calendar highlight) so it stays visible even
                after navigating to a different month — easy to lose track
                of otherwise and book the wrong day entirely. */}
            {!respondingToCR && selectedBooking?.preferred_date && (
              <div style={{ background: 'rgba(210,175,80,0.08)', border: '0.5px solid rgba(210,175,80,0.25)', borderRadius: 6, padding: '10px 14px', marginBottom: 16, fontSize: 12, color: 'rgba(210,175,80,0.9)' }}>
                <strong>Client requested:</strong> {new Date(selectedBooking.preferred_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}{selectedBooking.preferred_time ? ' at ' + formatTime12(selectedBooking.preferred_time) : ''}
              </div>
            )}

            {eventLink ? (
              <div style={{ background: 'rgba(100,200,130,0.08)', border: '0.5px solid rgba(100,200,130,0.25)', borderRadius: 6, padding: '16px 18px', marginBottom: 20 }}>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'rgba(100,200,130,0.9)', marginBottom: 8 }}>✓ Calendar event created</div>
                <a href={eventLink} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11, color: 'rgba(100,150,220,0.8)', textDecoration: 'none' }}>Open in Google Calendar →</a>
              </div>
            ) : (
              <>
                <div className="ec-form-grid-3" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 14, marginBottom: 16 }}>
                  <div style={{ gridColumn: 'span 3' }}>
                    <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>{meetingMode ? 'Meeting date' : 'Shoot date'} {shootDate && '— ' + new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ',{weekday:'long',day:'numeric',month:'long'})}</label>
                    {(() => {
                      const today = new Date(); today.setHours(0,0,0,0)
                      const viewMonth = new Date(today.getFullYear(), today.getMonth() + scheduleMonthOffset, 1)
                      const startDay = viewMonth.getDay() === 0 ? 6 : viewMonth.getDay() - 1
                      const daysInMonth = new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 0).getDate()
                      const shootsByDate: Record<string, any[]> = {}
                      dashProjects.forEach((p: any) => {
                        if (p.shoot_date) {
                          if (!shootsByDate[p.shoot_date]) shootsByDate[p.shoot_date] = []
                          shootsByDate[p.shoot_date].push(p)
                        }
                      })
                      const shootDatesSet = new Set(Object.keys(shootsByDate))
                      const cells = []
                      for (let i = 0; i < startDay; i++) cells.push(null)
                      for (let d = 1; d <= daysInMonth; d++) cells.push(d)
                      const days = ['M','T','W','T','F','S','S']
                      return (
                        <div style={{ background: 'rgba(200,194,187,0.03)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, padding: 12, marginBottom: 10 }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                            <button type="button" onClick={() => setScheduleMonthOffset(o => Math.max(0, o - 1))} disabled={scheduleMonthOffset === 0} style={{ background: 'transparent', border: 'none', color: scheduleMonthOffset === 0 ? 'rgba(200,194,187,0.15)' : 'rgba(200,194,187,0.6)', cursor: scheduleMonthOffset === 0 ? 'default' : 'pointer', fontSize: 13, padding: '2px 8px', fontFamily: 'inherit' }}>‹</button>
                            <div style={{ fontSize: 11, fontWeight: 500, color: '#C8C2BB', textAlign: 'center' }}>{viewMonth.toLocaleDateString('en-NZ',{month:'long',year:'numeric'})}</div>
                            <button type="button" onClick={() => setScheduleMonthOffset(o => o + 1)} style={{ background: 'transparent', border: 'none', color: 'rgba(200,194,187,0.6)', cursor: 'pointer', fontSize: 13, padding: '2px 8px', fontFamily: 'inherit' }}>›</button>
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 3, marginBottom: 4 }}>
                            {days.map((d,i) => <div key={i} style={{ fontSize: 9, textAlign: 'center', color: 'rgba(200,194,187,0.3)' }}>{d}</div>)}
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 3 }}>
                            {cells.map((d, i) => {
                              if (!d) return <div key={i} />
                              const dateStr = `${viewMonth.getFullYear()}-${String(viewMonth.getMonth()+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`
                              const hasShoot = shootDatesSet.has(dateStr)
                              const isSelected = shootDate === dateStr
                              const isPast = new Date(dateStr) < today
                              // The client's originally-requested day gets its
                              // own persistent ring regardless of selection —
                              // stays visible across month navigation, unlike
                              // the ephemeral "selected" state.
                              const isRequested = !respondingToCR && selectedBooking?.preferred_date === dateStr
                              return (
                                <div key={i} style={{ position: 'relative' }} onMouseEnter={() => hasShoot && setHoveredDate(dateStr)} onMouseLeave={() => setHoveredDate(null)}>
                                  <div onClick={() => !isPast && setShootDate(dateStr)} style={{ height: 30, borderRadius: 4, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', cursor: isPast ? 'default' : 'pointer', background: isSelected ? '#C8C2BB' : hasShoot ? 'rgba(210,175,80,0.12)' : 'transparent', border: isRequested ? '1.5px solid rgba(100,200,130,0.9)' : '0.5px solid ' + (isSelected ? '#C8C2BB' : hasShoot ? 'rgba(210,175,80,0.35)' : 'rgba(200,194,187,0.06)'), boxShadow: isRequested && !isSelected ? 'inset 0 0 0 1px rgba(100,200,130,0.3)' : 'none' }}>
                                    <span style={{ fontSize: 11, fontWeight: isSelected || isRequested ? 700 : 400, color: isSelected ? '#111' : isPast ? 'rgba(200,194,187,0.2)' : isRequested ? 'rgba(100,200,130,0.95)' : '#C8C2BB' }}>{d}</span>
                                    {hasShoot && !isSelected && <div style={{ width: 4, height: 4, borderRadius: '50%', background: 'rgba(210,175,80,0.9)', marginTop: 1 }} />}
                                  </div>
                                  {hasShoot && hoveredDate === dateStr && (
                                    <div style={{ position: 'absolute', bottom: '105%', left: '50%', transform: 'translateX(-50%)', background: '#14181F', border: '0.5px solid rgba(210,175,80,0.3)', borderRadius: 6, padding: '10px 12px', zIndex: 100, width: 200, boxShadow: '0 4px 20px rgba(0,0,0,0.4)' }}>
                                      <div style={{ fontSize: 9, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'rgba(210,175,80,0.7)', marginBottom: 6 }}>Shoot booked</div>
                                      {(shootsByDate[dateStr] || []).map((proj: any, pi: number) => (
                                        <div key={pi} style={{ marginBottom: pi < (shootsByDate[dateStr] || []).length - 1 ? 8 : 0 }}>
                                          <div style={{ fontSize: 11, fontWeight: 500, color: '#C8C2BB', marginBottom: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{proj.title}</div>
                                          <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.5)' }}>{proj.client}{proj.shoot_window_start && proj.shoot_window_end ? ` · ${formatTime12(proj.shoot_window_start)}–${formatTime12(proj.shoot_window_end)}` : ''}</div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                          <div style={{ display: 'flex', gap: 12, marginTop: 8, paddingTop: 8, borderTop: '0.5px solid rgba(200,194,187,0.07)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}><div style={{ width: 6, height: 6, borderRadius: '50%', background: 'rgba(210,175,80,0.9)' }} /><span style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)' }}>Shoot booked</span></div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}><div style={{ width: 12, height: 12, borderRadius: 2, background: '#C8C2BB' }} /><span style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)' }}>Selected</span></div>
                            {!respondingToCR && selectedBooking?.preferred_date && <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}><div style={{ width: 12, height: 12, borderRadius: 2, border: '1.5px solid rgba(100,200,130,0.9)' }} /><span style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)' }}>Client requested</span></div>}
                          </div>
                        </div>
                      )
                    })()}
                  </div>
                  <div>
                    <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>Start time</label>
                    <select value={startTime} onChange={e => setStartTime(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 4, padding: '9px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}>
                      {['06:00','06:30','07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>End time</label>
                    <select value={endTime} onChange={e => setEndTime(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 4, padding: '9px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}>
                      {['07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00','18:30','19:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>Duration</label>
                    <div style={{ fontSize: 12, color: '#C8C2BB', padding: '9px 0' }}>
                      {(() => { const s = startTime.split(':').map(Number); const e = endTime.split(':').map(Number); const mins = (e[0]*60+e[1]) - (s[0]*60+s[1]); return mins > 0 ? `${Math.floor(mins/60)}h ${mins%60 > 0 ? mins%60+'m' : ''}`.trim() : '—' })()}
                    </div>
                  </div>
                </div>

                {/* OTHER SHOOTS THAT DAY — the calendar dot only says a day has
                    *something* booked; once a date's picked, show every other
                    shoot's actual time range here so a start/end time can be
                    chosen without double-booking, and flag it in red if the
                    chosen range actually overlaps one. */}
                {shootDate && (() => {
                  const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m }
                  const sameDay = dashProjects.filter((p: any) => p.shoot_date === shootDate && p.id !== respondingToCR?.project_id)
                  if (sameDay.length === 0) return null
                  const chosenS = toMin(startTime), chosenE = toMin(endTime)
                  return (
                    <div style={{ marginBottom: 16 }}>
                      <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>Also booked that day</label>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {sameDay.map((p: any) => {
                          const hasWindow = !!(p.shoot_window_start && p.shoot_window_end)
                          const conflict = hasWindow && chosenS < toMin(p.shoot_window_end) && toMin(p.shoot_window_start) < chosenE
                          return (
                            <div key={p.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 12px', borderRadius: 5, background: conflict ? 'rgba(210,90,90,0.1)' : 'rgba(200,194,187,0.03)', border: `0.5px solid ${conflict ? 'rgba(210,90,90,0.4)' : 'rgba(200,194,187,0.09)'}` }}>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontSize: 11.5, color: '#C8C2BB', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>{p.title || p.address}</div>
                                <div style={{ fontSize: 10, color: 'rgba(200,194,187,0.45)' }}>{p.client}</div>
                              </div>
                              <div style={{ fontSize: 11, fontWeight: conflict ? 600 : 400, color: conflict ? 'rgba(210,90,90,0.9)' : 'rgba(200,194,187,0.5)', flexShrink: 0, whiteSpace: 'nowrap' as const }}>
                                {hasWindow ? `${formatTime12(p.shoot_window_start)}–${formatTime12(p.shoot_window_end)}` : 'No time set'}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                      {sameDay.some((p: any) => p.shoot_window_start && p.shoot_window_end && chosenS < toMin(p.shoot_window_end) && toMin(p.shoot_window_start) < chosenE) && (
                        <div style={{ marginTop: 8, fontSize: 11, color: 'rgba(210,90,90,0.9)' }}>⚠ This overlaps a shoot already booked that day.</div>
                      )}
                    </div>
                  )
                })()}

                {!meetingMode && !respondingToCR && (
                  <div onClick={() => setNeedsBrief(b => !b)} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, cursor: 'pointer' }}>
                    <div style={{ width: 18, height: 18, borderRadius: 4, border: `1.5px solid ${needsBrief ? 'rgba(100,150,220,0.6)' : 'rgba(200,194,187,0.2)'}`, background: needsBrief ? 'rgba(100,150,220,0.15)' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                      {needsBrief && <span style={{ fontSize: 10, color: 'rgba(100,150,220,0.9)' }}>✓</span>}
                    </div>
                    <label style={{ fontSize: 12, color: 'rgba(200,194,187,0.6)', cursor: 'pointer' }}>Needs a brief before it's shoot-ready <span style={{ color: 'rgba(200,194,187,0.35)' }}>— otherwise this goes straight to Pre-Production</span></label>
                  </div>
                )}

                <div style={{ background: 'rgba(61,71,86,0.2)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 5, padding: '12px 14px', marginBottom: 20, fontSize: 11, color: 'rgba(200,194,187,0.5)', lineHeight: 1.6 }}>
                  <div style={{ fontWeight: 500, color: '#C8C2BB', marginBottom: 4 }}>Calendar invite will be sent to:</div>
                  <div>• cody@examplecontent.co.nz (Example Content)</div>
                  <div>• {selectedBooking?.client_email || respondingToCR?.client_email} (Client)</div>
                </div>

                {!calendarConnected && (
                  <div style={{ background: 'rgba(210,175,80,0.08)', border: '0.5px solid rgba(210,175,80,0.2)', borderRadius: 5, padding: '10px 14px', marginBottom: 16, fontSize: 11, color: 'rgba(210,175,80,0.8)' }}>
                    Google isn't connected yet — creating this event will prompt you to connect.
                  </div>
                )}
              </>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
              <button onClick={() => { setScheduleModal(false); setEventLink(''); setRespondingToCR(null); setMeetingMode(false) }} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>
                {eventLink ? 'Close' : 'Cancel'}
              </button>
              {!eventLink && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button disabled={confirmingBooking || creatingEvent} onClick={async () => {
                    if (confirmingBooking || creatingEvent) return
                    setConfirmingBooking(true)
                    try {
                    if (respondingToCR && shootDate) {
                      if (respondingToCR.project_id) {
                        await supabase.from('projects1').update({ shoot_date: shootDate, shoot_window_start: startTime, shoot_window_end: endTime, general_notes: (respondingToCR.general_notes || '') + '\n\n[RESCHEDULED ' + new Date().toLocaleDateString('en-NZ') + '] New date: ' + new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ',{weekday:'long',day:'numeric',month:'long',year:'numeric'}) + ' at ' + formatTime12(startTime) }).eq('id', respondingToCR.project_id)
                        // Patch the existing Google Calendar event onto the new
                        // date/time instead of leaving it untouched — this branch
                        // used to skip the calendar entirely, so a reschedule here
                        // never showed up on the studio's calendar at all.
                        const crProject = dashProjects.find((p: any) => p.id === respondingToCR.project_id)
                        await logProjectEvent(respondingToCR.project_id, 'milestone', `Shoot rescheduled to ${new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} at ${formatTime12(startTime)}`, user?.email || null)
                        await ensureShootTimeEntry(respondingToCR.project_id, shootDate, startTime, endTime)
                        try {
                          const res = await fetch('/api/calendar', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              title: `Example Content — ${respondingToCR.project_title || 'Shoot'}`,
                              date: shootDate,
                              startTime, endTime,
                              clientEmail: respondingToCR.client_email,
                              location: crProject?.address || '',
                              description: `Confirmed shoot for ${respondingToCR.client_name || respondingToCR.client_email}`,
                              eventId: crProject?.calendar_event_id || undefined,
                              projectId: respondingToCR.project_id,
                            }),
                          })
                          const calData = await res.json()
                          if (calData.success && calData.eventId && calData.eventId !== crProject?.calendar_event_id) {
                            await supabase.from('projects1').update({ calendar_event_id: calData.eventId }).eq('id', respondingToCR.project_id)
                          } else if (!calData.success && calData.error !== 'Not authenticated') {
                            notify('Shoot date updated, but the calendar event failed: ' + calData.error, 'error')
                          }
                        } catch (e) { console.error('Calendar reschedule error:', e) }
                      }
                      await supabase.from('change_requests').update({ status: 'resolved' }).eq('id', respondingToCR.id)
                      setChangeRequests((p: any[]) => p.filter((r: any) => r.id !== respondingToCR.id))
                      setChangeRequestCount((c: number) => c - 1)
                      // Notify client of rescheduled date
      await supabase.from('notifications').insert([{
        user_email: respondingToCR.client_email,
        type: 'change_confirmed',
        title: 'Shoot rescheduled',
        message: 'Your change request for ' + respondingToCR.project_title + ' has been confirmed. New shoot date: ' + new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ',{weekday:'long',day:'numeric',month:'long',year:'numeric'}) + ' at ' + formatTime12(startTime),
        project_id: respondingToCR.project_id || null,
        read: false,
      }])
      setRespondingToCR(null); setScheduleModal(false); setShootDate('')
                    } else if (meetingMode) {
                      await bookMeeting(selectedBooking)
                      setScheduleModal(false); setEventLink(''); setMeetingMode(false)
                    } else {
                      const proj = await confirmBooking(selectedBooking)
                      if (proj?.id && shootDate) {
                        await supabase.from('projects1').update({ general_notes: (selectedBooking?.notes || '') + '\n\nShoot confirmed: ' + new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ',{weekday:'long',day:'numeric',month:'long',year:'numeric'}) + ' at ' + formatTime12(startTime) }).eq('id', proj.id)
                        await logProjectEvent(proj.id, 'milestone', `Shoot confirmed for ${new Date(shootDate + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} at ${formatTime12(startTime)}`, user?.email || null)
                      }
                      setScheduleModal(false); setEventLink('')
                      if (proj?.id) router.push('/portal/studio/projects/' + proj.id)
                    }
                    } finally { setConfirmingBooking(false) }
                  }} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: confirmingBooking ? 'rgba(200,194,187,0.2)' : 'rgba(200,194,187,0.5)', background: 'transparent', cursor: confirmingBooking ? 'not-allowed' : 'pointer', fontFamily: 'inherit' }}>
                    {confirmingBooking ? 'Saving...' : respondingToCR ? 'Confirm new date' : meetingMode ? 'Book meeting without calendar' : 'Confirm without calendar'}
                  </button>
                  {!respondingToCR && <button onClick={() => meetingMode ? createMeetingEvent(selectedBooking) : createCalendarEvent(selectedBooking)} disabled={creatingEvent || confirmingBooking || !shootDate} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: creatingEvent || confirmingBooking || !shootDate ? 'rgba(200,194,187,0.1)' : '#C8C2BB', color: creatingEvent || confirmingBooking || !shootDate ? 'rgba(200,194,187,0.3)' : '#111', border: 'none', cursor: creatingEvent || confirmingBooking || !shootDate ? 'not-allowed' : 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>
                    {creatingEvent ? 'Creating event...' : meetingMode ? '📅 Book meeting & add to calendar' : '📅 Confirm & add to calendar'}
                  </button>}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* PROPOSE / RE-PROPOSE DATE-TIME MODAL — real Google Calendar week view */}
      {proposeModal && proposeBooking && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, padding: 28, width: 820, maxWidth: '95vw', maxHeight: '90vh', overflowY: 'auto' }}>
            <div style={{ fontSize: 14, fontWeight: 500, color: '#fff', marginBottom: 6 }}>{proposeBooking.status === 'meeting_booked' || proposeBooking.status === 'meeting_alt_requested' ? 'Propose a new meeting time' : proposeBooking.status === 'alt_requested' || proposeBooking.status === 'date_proposed' ? 'Propose a new time' : 'Propose a date/time'}</div>
            <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.4)', marginBottom: 20, lineHeight: 1.6 }}>
              {(proposeBooking.address || proposeBooking.shoot_package) + ' · ' + (proposeBooking.client_name || proposeBooking.client_email)}
            </div>

            {proposeBooking.preferred_date && (
              <div style={{ background: 'rgba(210,175,80,0.08)', border: '0.5px solid rgba(210,175,80,0.25)', borderRadius: 6, padding: '10px 14px', marginBottom: 16, fontSize: 12, color: 'rgba(210,175,80,0.9)' }}>
                <strong>Client requested:</strong> {new Date(proposeBooking.preferred_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}{proposeBooking.preferred_time ? ' at ' + formatTime12(proposeBooking.preferred_time) : ''}
              </div>
            )}

            {proposeBooking.client_response_message && (
              <div style={{ background: 'rgba(210,175,80,0.08)', border: '0.5px solid rgba(210,175,80,0.2)', borderRadius: 6, padding: '10px 14px', marginBottom: 16, fontSize: 11, color: 'rgba(210,175,80,0.85)', lineHeight: 1.6 }}>
                <div style={{ fontWeight: 500, marginBottom: 2 }}>Client's note:</div>
                <div style={{ fontStyle: 'italic' }}>"{proposeBooking.client_response_message}"</div>
              </div>
            )}

            {(() => {
              const today = new Date(); today.setHours(0, 0, 0, 0)
              const monday = mondayOf(new Date())
              monday.setDate(monday.getDate() + proposeWeekOffset * 7)
              const days = []
              for (let i = 0; i < 7; i++) { const d = new Date(monday); d.setDate(monday.getDate() + i); days.push(d) }
              const shootDatesSet = new Set(dashProjects.filter((p: any) => p.shoot_date).map((p: any) => p.shoot_date))
              const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
              return (
                <div style={{ background: 'rgba(200,194,187,0.03)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, padding: 12, marginBottom: 16 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                    <button type="button" onClick={() => setProposeWeekOffset(o => Math.max(0, o - 1))} disabled={proposeWeekOffset === 0} style={{ background: 'transparent', border: 'none', color: proposeWeekOffset === 0 ? 'rgba(200,194,187,0.15)' : 'rgba(200,194,187,0.6)', cursor: proposeWeekOffset === 0 ? 'default' : 'pointer', fontSize: 13, padding: '2px 8px', fontFamily: 'inherit' }}>‹</button>
                    <div style={{ fontSize: 11, fontWeight: 500, color: '#C8C2BB', textAlign: 'center' }}>
                      {days[0].toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} – {days[6].toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                      {loadingWeekBusy && <span style={{ color: 'rgba(200,194,187,0.3)', marginLeft: 8 }}>loading…</span>}
                    </div>
                    <button type="button" onClick={() => setProposeWeekOffset(o => o + 1)} style={{ background: 'transparent', border: 'none', color: 'rgba(200,194,187,0.6)', cursor: 'pointer', fontSize: 13, padding: '2px 8px', fontFamily: 'inherit' }}>›</button>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 6 }}>
                    {days.map((d, i) => {
                      const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
                      const isPast = d < today
                      const isSelected = proposeDate === dateStr
                      const isRequested = proposeBooking.preferred_date === dateStr
                      const busy = weekBusy[dateStr] || []
                      const hasInternalShoot = shootDatesSet.has(dateStr)
                      return (
                        <div key={i} onClick={() => !isPast && setProposeDate(dateStr)} style={{ borderRadius: 5, padding: '8px 6px', minHeight: 100, minWidth: 0, overflow: 'hidden', cursor: isPast ? 'default' : 'pointer', background: isSelected ? 'rgba(200,194,187,0.12)' : 'rgba(200,194,187,0.02)', border: isRequested ? '1.5px solid rgba(100,200,130,0.9)' : '0.5px solid ' + (isSelected ? '#C8C2BB' : 'rgba(200,194,187,0.07)'), opacity: isPast ? 0.35 : 1 }}>
                          <div style={{ fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 2 }}>{dayLabels[i]}</div>
                          <div style={{ fontSize: 13, fontWeight: isSelected || isRequested ? 700 : 400, color: isSelected ? '#fff' : isRequested ? 'rgba(100,200,130,0.95)' : '#C8C2BB', marginBottom: 6 }}>{d.getDate()}</div>
                          {hasInternalShoot && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 3 }}>
                              <div style={{ width: 5, height: 5, borderRadius: '50%', background: 'rgba(210,175,80,0.9)', flexShrink: 0 }} />
                              <span style={{ fontSize: 8, color: 'rgba(210,175,80,0.8)' }}>Shoot</span>
                            </div>
                          )}
                          {busy.slice(0, 3).map((b, bi) => (
                            <div key={bi} title={b.title || 'Busy'} style={{ fontSize: 8, color: 'rgba(220,120,120,0.9)', background: 'rgba(220,120,120,0.1)', border: '0.5px solid rgba(220,120,120,0.25)', borderRadius: 3, padding: '2px 4px', marginBottom: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {new Date(b.start).toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit', timeZone: 'Pacific/Auckland' })}{b.title ? ' ' + b.title : ''}
                            </div>
                          ))}
                          {busy.length > 3 && <div style={{ fontSize: 8, color: 'rgba(200,194,187,0.35)' }}>+{busy.length - 3} more</div>}
                        </div>
                      )
                    })}
                  </div>
                  <div style={{ display: 'flex', gap: 12, marginTop: 10, paddingTop: 8, borderTop: '0.5px solid rgba(200,194,187,0.07)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}><div style={{ width: 8, height: 8, borderRadius: 2, background: 'rgba(220,120,120,0.15)', border: '0.5px solid rgba(220,120,120,0.4)' }} /><span style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)' }}>Busy (Google Calendar)</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}><div style={{ width: 6, height: 6, borderRadius: '50%', background: 'rgba(210,175,80,0.9)' }} /><span style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)' }}>Internal shoot</span></div>
                    {proposeBooking.preferred_date && <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}><div style={{ width: 8, height: 8, borderRadius: 2, border: '1.5px solid rgba(100,200,130,0.9)' }} /><span style={{ fontSize: 9, color: 'rgba(200,194,187,0.4)' }}>Client requested</span></div>}
                  </div>
                </div>
              )
            })()}

            <div className="ec-form-grid-3" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 14, marginBottom: 20 }}>
              <div>
                <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>Start time</label>
                <select value={proposeStart} onChange={e => setProposeStart(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 4, padding: '9px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}>
                  {['06:00','06:30','07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>End time</label>
                <select value={proposeEnd} onChange={e => setProposeEnd(e.target.value)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 4, padding: '9px 12px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}>
                  {['07:00','07:30','08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:00','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00','18:30','19:00'].map(t => <option key={t} value={t}>{formatTime12(t)}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.4)', marginBottom: 6, display: 'block' }}>Duration</label>
                <div style={{ fontSize: 12, color: '#C8C2BB', padding: '9px 0' }}>
                  {(() => { const s = proposeStart.split(':').map(Number); const e = proposeEnd.split(':').map(Number); const mins = (e[0] * 60 + e[1]) - (s[0] * 60 + s[1]); return mins > 0 ? `${Math.floor(mins / 60)}h ${mins % 60 > 0 ? mins % 60 + 'm' : ''}`.trim() : '—' })()}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
              <button onClick={() => { setProposeModal(false); setProposeBooking(null) }} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>
                Cancel
              </button>
              <button disabled={proposingDate || !proposeDate} onClick={submitProposal} style={{ fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: proposingDate || !proposeDate ? 'rgba(200,194,187,0.1)' : '#C8C2BB', color: proposingDate || !proposeDate ? 'rgba(200,194,187,0.3)' : '#111', border: 'none', cursor: proposingDate || !proposeDate ? 'not-allowed' : 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>
                {proposingDate ? 'Sending...' : 'Propose this time to client'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PROJECT MODAL */}
      {modalProject && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={async e => { if (e.target === e.currentTarget) { await saveModalProject(); setModalProject(null); setModalEditing(false) } }}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, width: '100%', maxWidth: 680, maxHeight: '90vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 24px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', position: 'sticky', top: 0, background: '#1A1F28', zIndex: 1 }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 500, color: '#fff' }}>{modalProject.title}</div>
                <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 2 }}>{modalProject.client} · {modalProject.category}</div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {!modalEditing ? (
                  <>
                    <button onClick={() => setModalEditing(true)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Edit</button>
                  </>
                ) : (
                  <>
                    <button onClick={() => setModalEditing(false)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
                    <button onClick={saveModalProject} disabled={modalSaving} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, background: modalSaved ? 'rgba(100,200,130,0.2)' : '#C8C2BB', color: modalSaved ? 'rgba(100,200,130,0.9)' : '#111', border: modalSaved ? '0.5px solid rgba(100,200,130,0.4)' : 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>{modalSaving ? 'Saving...' : modalSaved ? '✓ Saved' : 'Save'}</button>
                  </>
                )}
                <button onClick={async () => { await saveModalProject(); setModalProject(null); setModalEditing(false) }} style={{ fontSize: 20, color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', cursor: 'pointer', lineHeight: 1, padding: '0 4px' }}>×</button>
              </div>
            </div>
            <div style={{ padding: 24 }}>
              <div style={{ marginBottom: 24 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
                  {['Enquiry','Pre-Production','Shooting','Post-Production','Revisions','Awaiting Confirmation','Completed'].map((stage, idx) => {
                    const SC: Record<string,string> = {'Enquiry':'rgba(200,194,187,0.55)','Pre-Production':'rgba(100,150,220,0.9)','Shooting':'rgba(210,175,80,0.9)','Post-Production':'rgba(210,90,90,0.9)','Revisions':'rgba(220,120,60,0.9)','Awaiting Confirmation':'rgba(100,200,130,0.9)','Completed':'rgba(100,200,130,0.9)'}
                    const stageIdx = ['Enquiry','Pre-Production','Shooting','Post-Production','Revisions','Awaiting Confirmation','Completed'].indexOf(modalProject.stage)
                    const isDone = idx < stageIdx; const isCurrent = idx === stageIdx
                    return (
                      <div key={stage} onClick={() => setModalProject((p: any) => p ? { ...p, stage, progress: STAGE_PROGRESS[stage] } : p)} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5, cursor: 'pointer', flex: 1 }}>
                        <div style={{ width: 26, height: 26, borderRadius: '50%', background: isDone ? 'rgba(100,200,130,0.15)' : isCurrent ? 'rgba(200,194,187,0.08)' : 'transparent', border: `1.5px solid ${isDone ? 'rgba(100,200,130,0.5)' : isCurrent ? SC[stage] : 'rgba(200,194,187,0.15)'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: isDone ? 'rgba(100,200,130,0.8)' : isCurrent ? SC[stage] : 'rgba(200,194,187,0.2)' }}>{isDone ? '✓' : idx+1}</div>
                        <span style={{ fontSize: 9, color: isCurrent ? '#C8C2BB' : 'rgba(200,194,187,0.3)', textAlign: 'center', lineHeight: 1.3 }}>{stageLabel(stage)}</span>
                      </div>
                    )
                  })}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                  <span style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>Progress</span>
                  <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>{modalProject.progress}%</span>
                </div>
                <input type="range" min="0" max="100" value={modalProject.progress} onChange={e => {
                  const val = parseInt(e.target.value)
                  const stage = val >= 100 ? 'Completed' : val >= 95 ? 'Awaiting Confirmation' : val >= 85 ? 'Revisions' : val >= 65 ? 'Post-Production' : val >= 35 ? 'Shooting' : 'Pre-Production'
                  setModalProject((p: any) => p ? { ...p, progress: val, stage } : p)
                }} style={{ width: '100%', accentColor: '#C8C2BB', cursor: 'pointer' }} />
              </div>
              <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 20 }}>
                {[{ label: 'Client', key: 'client' }, { label: 'Email', key: 'email' }].map(({ label, key }) => (
                  <div key={key}>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{label}</div>
                    {modalEditing ? <input value={modalProject[key] || ''} onChange={e => setModalProject((p: any) => p ? { ...p, [key]: e.target.value } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject[key] || '—'}</div>}
                  </div>
                ))}
                <div style={{ gridColumn: 'span 2' }}>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{modalProject.category === 'Property' ? 'Property address' : 'Shoot location'}</div>
                  {modalEditing ? <input value={modalProject.address || ''} onChange={e => setModalProject((p: any) => p ? { ...p, address: e.target.value } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject.address || '—'}</div>}
                </div>
                <div>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Stage</div>
                  {modalEditing ? (
                    <select value={modalProject.stage} onChange={e => setModalProject((p: any) => p ? { ...p, stage: e.target.value, progress: STAGE_PROGRESS[e.target.value] } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}>
                      {['Enquiry','Pre-Production','Shooting','Post-Production','Revisions','Awaiting Confirmation','Completed'].map(s => <option key={s} value={s}>{stageLabel(s)}</option>)}
                    </select>
                  ) : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject.stage}</div>}
                </div>
              </div>
              <div className="ec-form-grid-3" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 14, marginBottom: 20 }}>
                {[{ label: 'Shoot date', key: 'shoot_date' }, { label: 'Draft due', key: 'draft_due' }, { label: 'Delivery date', key: 'delivery_due' }].map(({ label, key }) => (
                  <div key={key}>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{label}</div>
                    {modalEditing ? <input type="date" value={modalProject[key] || ''} onChange={e => setModalProject((p: any) => p ? { ...p, [key]: e.target.value } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject[key] ? new Date(modalProject[key]).toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'}) : '-'}</div>}
                  </div>
                ))}
              </div>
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
                <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Google Drive</div>
                {modalEditing ? <input value={modalProject.drive_url || ''} onChange={e => setModalProject((p: any) => p ? { ...p, drive_url: e.target.value } : p)} placeholder="https://drive.google.com/drive/folders/..." style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : modalProject.drive_url ? <a href={modalProject.drive_url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13, color: 'rgba(100,150,220,0.8)', textDecoration: 'none' }}>📁 Open project folder →</a> : <div style={{ fontSize: 13, color: 'rgba(200,194,187,0.25)' }}>No folder linked</div>}
              </div>
              {(modalProject.general_notes || modalProject.editor_notes) && (
                <div style={{ marginBottom: 20 }}>
                  {modalProject.general_notes && (
                    <div style={{ marginBottom: 14 }}>
                      <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Notes</div>
                      <div style={{ background: 'rgba(200,194,187,0.04)', borderRadius: 4, padding: '2px 12px', border: '0.5px solid rgba(200,194,187,0.08)' }}><LabeledNotes text={modalProject.general_notes} /></div>
                    </div>
                  )}
                  {modalProject.editor_notes && (
                    <div>
                      <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Editor notes</div>
                      <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.6)', lineHeight: 1.7, background: 'rgba(100,150,220,0.05)', borderRadius: 4, padding: '10px 12px', border: '0.5px solid rgba(100,150,220,0.15)' }}>{modalProject.editor_notes}</div>
                    </div>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 16, borderTop: '0.5px solid rgba(200,194,187,0.09)' }}>
                <button onClick={async () => { await saveModalProject(); setModalProject(null); setModalEditing(false); router.push('/portal/studio/projects') }} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>← Back to projects</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* PROJECT MODAL */}
      {modalProject && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={async e => { if (e.target === e.currentTarget) { await saveModalProject(); setModalProject(null); setModalEditing(false) } }}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, width: '100%', maxWidth: 680, maxHeight: '90vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 24px', borderBottom: '0.5px solid rgba(200,194,187,0.09)', position: 'sticky', top: 0, background: '#1A1F28', zIndex: 1 }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 500, color: '#fff' }}>{modalProject.title}</div>
                <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 2 }}>{modalProject.client} · {modalProject.category}</div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {!modalEditing ? (
                  <>
                    <button onClick={() => setModalEditing(true)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Edit</button>
                  </>
                ) : (
                  <>
                    <button onClick={() => setModalEditing(false)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
                    <button onClick={saveModalProject} disabled={modalSaving} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '6px 12px', borderRadius: 3, background: modalSaved ? 'rgba(100,200,130,0.2)' : '#C8C2BB', color: modalSaved ? 'rgba(100,200,130,0.9)' : '#111', border: modalSaved ? '0.5px solid rgba(100,200,130,0.4)' : 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>{modalSaving ? 'Saving...' : modalSaved ? '✓ Saved' : 'Save'}</button>
                  </>
                )}
                <button onClick={async () => { await saveModalProject(); setModalProject(null); setModalEditing(false) }} style={{ fontSize: 20, color: 'rgba(200,194,187,0.4)', background: 'transparent', border: 'none', cursor: 'pointer', lineHeight: 1, padding: '0 4px' }}>×</button>
              </div>
            </div>
            <div style={{ padding: 24 }}>
              <div style={{ marginBottom: 24 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
                  {['Enquiry','Pre-Production','Shooting','Post-Production','Revisions','Awaiting Confirmation','Completed'].map((stage, idx) => {
                    const SC: Record<string,string> = {'Enquiry':'rgba(200,194,187,0.55)','Pre-Production':'rgba(100,150,220,0.9)','Shooting':'rgba(210,175,80,0.9)','Post-Production':'rgba(210,90,90,0.9)','Revisions':'rgba(220,120,60,0.9)','Awaiting Confirmation':'rgba(100,200,130,0.9)','Completed':'rgba(100,200,130,0.9)'}
                    const stageIdx = ['Enquiry','Pre-Production','Shooting','Post-Production','Revisions','Awaiting Confirmation','Completed'].indexOf(modalProject.stage)
                    const isDone = idx < stageIdx; const isCurrent = idx === stageIdx
                    return (
                      <div key={stage} onClick={() => setModalProject((p: any) => p ? { ...p, stage, progress: STAGE_PROGRESS[stage] } : p)} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5, cursor: 'pointer', flex: 1 }}>
                        <div style={{ width: 26, height: 26, borderRadius: '50%', background: isDone ? 'rgba(100,200,130,0.15)' : isCurrent ? 'rgba(200,194,187,0.08)' : 'transparent', border: `1.5px solid ${isDone ? 'rgba(100,200,130,0.5)' : isCurrent ? SC[stage] : 'rgba(200,194,187,0.15)'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: isDone ? 'rgba(100,200,130,0.8)' : isCurrent ? SC[stage] : 'rgba(200,194,187,0.2)' }}>{isDone ? '✓' : idx+1}</div>
                        <span style={{ fontSize: 9, color: isCurrent ? '#C8C2BB' : 'rgba(200,194,187,0.3)', textAlign: 'center', lineHeight: 1.3 }}>{stageLabel(stage)}</span>
                      </div>
                    )
                  })}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                  <span style={{ fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)' }}>Progress</span>
                  <span style={{ fontSize: 12, fontWeight: 500, color: '#C8C2BB' }}>{modalProject.progress}%</span>
                </div>
                <input type="range" min="0" max="100" value={modalProject.progress} onChange={e => {
                  const val = parseInt(e.target.value)
                  const stage = val >= 100 ? 'Completed' : val >= 95 ? 'Awaiting Confirmation' : val >= 85 ? 'Revisions' : val >= 65 ? 'Post-Production' : val >= 35 ? 'Shooting' : 'Pre-Production'
                  setModalProject((p: any) => p ? { ...p, progress: val, stage } : p)
                }} style={{ width: '100%', accentColor: '#C8C2BB', cursor: 'pointer' }} />
              </div>
              <div className="ec-form-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 20 }}>
                {[{ label: 'Client', key: 'client' }, { label: 'Email', key: 'email' }].map(({ label, key }) => (
                  <div key={key}>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{label}</div>
                    {modalEditing ? <input value={modalProject[key] || ''} onChange={e => setModalProject((p: any) => p ? { ...p, [key]: e.target.value } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject[key] || '—'}</div>}
                  </div>
                ))}
                <div style={{ gridColumn: 'span 2' }}>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{modalProject.category === 'Property' ? 'Property address' : 'Shoot location'}</div>
                  {modalEditing ? <input value={modalProject.address || ''} onChange={e => setModalProject((p: any) => p ? { ...p, address: e.target.value } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject.address || '—'}</div>}
                </div>
                <div>
                  <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Stage</div>
                  {modalEditing ? (
                    <select value={modalProject.stage} onChange={e => setModalProject((p: any) => p ? { ...p, stage: e.target.value, progress: STAGE_PROGRESS[e.target.value] } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }}>
                      {['Enquiry','Pre-Production','Shooting','Post-Production','Revisions','Awaiting Confirmation','Completed'].map(s => <option key={s} value={s}>{stageLabel(s)}</option>)}
                    </select>
                  ) : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject.stage}</div>}
                </div>
              </div>
              <div className="ec-form-grid-3" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 14, marginBottom: 20 }}>
                {[{ label: 'Shoot date', key: 'shoot_date' }, { label: 'Draft due', key: 'draft_due' }, { label: 'Delivery date', key: 'delivery_due' }].map(({ label, key }) => (
                  <div key={key}>
                    <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>{label}</div>
                    {modalEditing ? <input type="date" value={modalProject[key] || ''} onChange={e => setModalProject((p: any) => p ? { ...p, [key]: e.target.value } : p)} style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : <div style={{ fontSize: 13, color: '#C8C2BB' }}>{modalProject[key] ? new Date(modalProject[key]).toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'}) : '—'}</div>}
                  </div>
                ))}
              </div>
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
                <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Google Drive</div>
                {modalEditing ? <input value={modalProject.drive_url || ''} onChange={e => setModalProject((p: any) => p ? { ...p, drive_url: e.target.value } : p)} placeholder="https://drive.google.com/drive/folders/..." style={{ background: 'rgba(200,194,187,0.04)', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 4, padding: '8px 10px', fontSize: 12, color: '#C8C2BB', fontFamily: 'inherit', outline: 'none', width: '100%' }} /> : modalProject.drive_url ? <a href={modalProject.drive_url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13, color: 'rgba(100,150,220,0.8)', textDecoration: 'none' }}>📁 Open project folder →</a> : <div style={{ fontSize: 13, color: 'rgba(200,194,187,0.25)' }}>No folder linked</div>}
              </div>
              {(modalProject.general_notes || modalProject.editor_notes) && (
                <div style={{ marginBottom: 20 }}>
                  {modalProject.general_notes && (
                    <div style={{ marginBottom: 14 }}>
                      <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Notes</div>
                      <div style={{ background: 'rgba(200,194,187,0.04)', borderRadius: 4, padding: '2px 12px', border: '0.5px solid rgba(200,194,187,0.08)' }}><LabeledNotes text={modalProject.general_notes} /></div>
                    </div>
                  )}
                  {modalProject.editor_notes && (
                    <div>
                      <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 6 }}>Editor notes</div>
                      <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.6)', lineHeight: 1.7, background: 'rgba(100,150,220,0.05)', borderRadius: 4, padding: '10px 12px', border: '0.5px solid rgba(100,150,220,0.15)' }}>{modalProject.editor_notes}</div>
                    </div>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 16, borderTop: '0.5px solid rgba(200,194,187,0.09)' }}>
                <button onClick={async () => { await saveModalProject(); setModalProject(null); setModalEditing(false); router.push('/portal/studio/projects') }} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 16px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>← Back to projects</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* DELIVERY MODAL */}
      {deliveryModal && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.85)', zIndex:300, display:'flex', alignItems:'center', justifyContent:'center', padding:20 }} onClick={() => setDeliveryModal(null)}>
          <div style={{ background:'#1A1F28', border:'0.5px solid rgba(200,194,187,0.15)', borderRadius:10, width:'100%', maxWidth:800, maxHeight:'90vh', overflow:'hidden', display:'flex', flexDirection:'column' }} onClick={e => e.stopPropagation()}>
            <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', padding:'18px 24px', borderBottom:'0.5px solid rgba(200,194,187,0.09)' }}>
              <div>
                <div style={{ fontSize:14, fontWeight:500, color:'#fff' }}>{deliveryModal.title}</div>
                <div style={{ fontSize:11, color:'rgba(200,194,187,0.4)', marginTop:2 }}>{deliveryModal.client} · Delivered</div>
              </div>
              <div style={{ display:'flex', gap:10 }}>
                <button onClick={() => { setModalProject(deliveryModal); setModalEditing(false); setDeliveryModal(null) }} style={{ fontSize:11, letterSpacing:'0.09em', textTransform:'uppercase', padding:'7px 14px', borderRadius:3, border:'0.5px solid rgba(200,194,187,0.2)', color:'rgba(200,194,187,0.5)', background:'transparent', cursor:'pointer', fontFamily:'inherit' }}>View project →</button>
                <button onClick={() => setDeliveryModal(null)} style={{ fontSize:20, color:'rgba(200,194,187,0.4)', background:'transparent', border:'none', cursor:'pointer' }}>×</button>
              </div>
            </div>
            <div style={{ overflowY:'auto', flex:1, padding:24 }}>
              {deliveryModal.drive_url ? (
                <StudioDriveFolder driveUrl={deliveryModal.drive_url} />
              ) : (
                <div style={{ textAlign:'center', color:'rgba(200,194,187,0.25)', fontSize:13, padding:'40px 0' }}>No files uploaded yet</div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* GOOGLE CONNECT PROMPT */}
      {showConnectPrompt && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', zIndex: 400, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={() => setShowConnectPrompt(false)}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, width: '100%', maxWidth: 420, padding: 28 }} onClick={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 500, color: '#fff', marginBottom: 8 }}>Connect Google</div>
            <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.5)', lineHeight: 1.7, marginBottom: 20 }}>
              Link your Google account to send calendar invites for shoots and automatically create project folders in Drive. You can do this anytime — booking confirmations and folder creation will prompt you again if you skip it.
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button onClick={() => setShowConnectPrompt(false)} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '9px 16px', borderRadius: 3, border: '0.5px solid rgba(200,194,187,0.2)', color: 'rgba(200,194,187,0.5)', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit' }}>Not now</button>
              <button onClick={connectGoogleCalendar} style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '9px 16px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Connect Google →</button>
            </div>
          </div>
        </div>
      )}
      {/* DAILY DIGEST — upcoming shoots/deliveries + revision requests, once per day per user */}
      {showDailyDigest && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', zIndex: 400, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={() => setShowDailyDigest(false)}>
          <div style={{ background: '#1A1F28', border: '0.5px solid rgba(200,194,187,0.15)', borderRadius: 10, width: '100%', maxWidth: 480, maxHeight: '85vh', overflowY: 'auto', padding: 28 }} onClick={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 500, color: '#fff', marginBottom: 4 }}>What's coming up</div>
            <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.4)', marginBottom: 20 }}>{new Date().toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long' })} · next 7 days</div>

            {videoFeedbackCount > 0 && (
              <div onClick={() => { setShowDailyDigest(false); setActiveView('revisions') }} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(210,90,90,0.08)', border: '0.5px solid rgba(210,90,90,0.25)', borderRadius: 6, padding: '12px 14px', marginBottom: 18, cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 500, color: 'rgba(210,90,90,0.9)' }}>{videoFeedbackCount} revision request{videoFeedbackCount !== 1 ? 's' : ''} awaiting a response</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 2 }}>Client feedback on delivered content</div>
                </div>
                <span style={{ fontSize: 11, color: 'rgba(210,90,90,0.8)' }}>Review →</span>
              </div>
            )}

            {digestRequestsCount > 0 && (
              <div onClick={() => { setShowDailyDigest(false); setActiveView('bookings') }} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(100,150,220,0.08)', border: '0.5px solid rgba(100,150,220,0.25)', borderRadius: 6, padding: '12px 14px', marginBottom: 18, cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 500, color: 'rgba(100,150,220,0.9)' }}>{digestRequestsCount} booking request{digestRequestsCount !== 1 ? 's' : ''} / change{digestRequestsCount !== 1 ? 's' : ''} to review</div>
                  <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)', marginTop: 2 }}>New bookings, reschedules and date responses</div>
                </div>
                <span style={{ fontSize: 11, color: 'rgba(100,150,220,0.8)' }}>Review →</span>
              </div>
            )}

            <div style={{ marginBottom: 18 }}>
              <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 8 }}>To do today ({digestTodos.length})</div>
              {digestTodos.length === 0 ? (
                <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>Nothing on your to-do list for today</div>
              ) : (
                <div style={{ background: '#14181F', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, overflow: 'hidden' }}>
                  {digestTodos.map((t: any, i: number) => (
                    <div key={t.id} onClick={() => { setShowDailyDigest(false); router.push('/portal/studio/todos') }} style={{ padding: '10px 14px', borderBottom: i < digestTodos.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: 'pointer', fontSize: 12, color: '#C8C2BB' }}>{t.text}</div>
                  ))}
                </div>
              )}
            </div>

            <div style={{ marginBottom: 18 }}>
              <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 8 }}>Upcoming shoots ({digestShoots.length})</div>
              {digestShoots.length === 0 ? (
                <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>Nothing shooting in the next 7 days</div>
              ) : (
                <div style={{ background: '#14181F', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, overflow: 'hidden' }}>
                  {digestShoots.map((p: any, i: number) => (
                    <div key={p.id} onClick={() => { setShowDailyDigest(false); router.push('/portal/studio/projects?open=' + p.id) }} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', borderBottom: i < digestShoots.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: 'pointer' }}>
                      <div>
                        <div style={{ fontSize: 12, color: '#C8C2BB' }}>{p.title}</div>
                        <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{p.client}</div>
                      </div>
                      <div style={{ fontSize: 11, color: 'rgba(210,175,80,0.8)' }}>{new Date(p.shoot_date + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'short', day: 'numeric', month: 'short' })}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div style={{ marginBottom: 24 }}>
              <div style={{ fontSize: 9, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'rgba(200,194,187,0.35)', marginBottom: 8 }}>Upcoming deliveries ({digestDeliveries.length})</div>
              {digestDeliveries.length === 0 ? (
                <div style={{ fontSize: 12, color: 'rgba(200,194,187,0.25)' }}>Nothing due in the next 7 days</div>
              ) : (
                <div style={{ background: '#14181F', border: '0.5px solid rgba(200,194,187,0.09)', borderRadius: 6, overflow: 'hidden' }}>
                  {digestDeliveries.map((p: any, i: number) => (
                    <div key={p.id} onClick={() => { setShowDailyDigest(false); router.push('/portal/studio/projects?open=' + p.id) }} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', borderBottom: i < digestDeliveries.length - 1 ? '0.5px solid rgba(200,194,187,0.06)' : 'none', cursor: 'pointer' }}>
                      <div>
                        <div style={{ fontSize: 12, color: '#C8C2BB' }}>{p.title}</div>
                        <div style={{ fontSize: 11, color: 'rgba(200,194,187,0.4)' }}>{p.client}</div>
                      </div>
                      <div style={{ fontSize: 11, color: 'rgba(100,200,130,0.8)' }}>{new Date(p.delivery_due + 'T12:00:00').toLocaleDateString('en-NZ', { weekday: 'short', day: 'numeric', month: 'short' })}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <button onClick={() => setShowDailyDigest(false)} style={{ width: '100%', fontSize: 11, letterSpacing: '0.09em', textTransform: 'uppercase', padding: '10px 16px', borderRadius: 3, background: '#C8C2BB', color: '#111', border: 'none', cursor: 'pointer', fontWeight: 500, fontFamily: 'inherit' }}>Got it</button>
          </div>
        </div>
      )}
    </main>
  )
}
