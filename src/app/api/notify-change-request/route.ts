import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { renderEmail } from '@/lib/emailTemplate'

const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!)

const STUDIO_EMAIL = 'cody@examplecontent.co.nz'

// Covers both "Request a change" and "Request cancellation" from the client
// portal — both land in the same change_requests table, and the studio
// needs to hear about either one the moment it comes in, not just see it
// sitting there next time someone opens the portal.
export async function POST(req: NextRequest) {
  const { type, clientName, clientEmail, projectTitle, message, projectId } = await req.json()

  if (!clientEmail) {
    return NextResponse.json({ error: 'Missing clientEmail' }, { status: 400 })
  }

  const isCancellation = type === 'cancellation'
  const notifTitle = isCancellation ? 'Cancellation requested' : 'Change requested'
  const notifMessage = `${clientName || clientEmail} requested a ${isCancellation ? 'cancellation' : 'change'}${projectTitle ? ' for ' + projectTitle : ''}.`
  const projectUrl = new URL(projectId ? `/portal/studio/projects?open=${projectId}` : '/portal/studio/projects', req.nextUrl.origin).toString()

  try {
    await supabase.from('notifications').insert([{
      user_email: STUDIO_EMAIL,
      type: isCancellation ? 'cancellation_requested' : 'change_requested',
      title: notifTitle,
      message: notifMessage,
      project_id: projectId || null,
      read: false,
    }])
  } catch (e) {
    console.error('Notification insert error:', e)
  }

  const resendKey = process.env.RESEND_API_KEY
  if (!resendKey) {
    return NextResponse.json({ success: true, emailSent: false, note: 'RESEND_API_KEY not configured — in-portal notification only' })
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL || 'Example Content <onboarding@resend.dev>',
        to: STUDIO_EMAIL,
        subject: `${notifTitle} — ${clientName || clientEmail}${projectTitle ? ': ' + projectTitle : ''}`,
        html: renderEmail({
          heading: isCancellation ? 'Cancellation<br/>requested.' : 'Change<br/>requested.',
          bodyHtml: `
            <p style="margin:0 0 16px;"><strong style="color:#111111;">${clientName || clientEmail}</strong> (${clientEmail}) requested a ${isCancellation ? 'cancellation' : 'change'}${projectTitle ? ' for <strong style="color:#111111;">' + projectTitle + '</strong>' : ''}.</p>
            <p style="margin:0; white-space:pre-wrap;">${message || ''}</p>
          `,
          cta: { label: 'Open in studio portal', url: projectUrl },
        }),
      }),
    })
    const emailData = await res.json()
    if (!res.ok) {
      console.error('Resend error:', emailData)
      return NextResponse.json({ success: true, emailSent: false, error: emailData })
    }
    return NextResponse.json({ success: true, emailSent: true })
  } catch (e) {
    console.error('Email send error:', e)
    return NextResponse.json({ success: true, emailSent: false })
  }
}
