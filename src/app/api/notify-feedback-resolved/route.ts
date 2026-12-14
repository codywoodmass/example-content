import { NextRequest, NextResponse } from 'next/server'
import { renderEmail } from '@/lib/emailTemplate'

// Fires when the studio marks a client's change request as done — a clearly
// branded "it's ready" email plus an in-app notification, same pattern as
// notify-time-changed, rather than leaving the client to notice the ✓
// Resolved tag only if they happen to reopen that clip's feedback thread.
export async function POST(req: NextRequest) {
  const { clientEmail, clientName, projectTitle, fileName } = await req.json()

  if (!clientEmail) {
    return NextResponse.json({ error: 'Missing clientEmail' }, { status: 400 })
  }

  const portalUrl = new URL('/portal/client', req.nextUrl.origin).toString()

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
        to: clientEmail,
        subject: `Your requested change has been made${projectTitle ? ' — ' + projectTitle : ''}`,
        html: renderEmail({
          heading: 'Your content has<br/>been updated.',
          intro: `Hi ${clientName || 'there'},`,
          bodyHtml: `<p style="margin:0;">The change you asked for${fileName ? ' on <strong style="color:#111111;">' + fileName + '</strong>' : ''}${projectTitle ? ' (' + projectTitle + ')' : ''} has been made — have a look when you get a chance.</p>`,
          cta: { label: 'Open portal', url: portalUrl },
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
