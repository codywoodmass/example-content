import { NextRequest, NextResponse } from 'next/server'
import { renderEmail } from '@/lib/emailTemplate'

// Fires when the studio replies to a client's feedback while the change is
// still in progress — acknowledges it was seen without claiming it's done
// (that's notify-feedback-resolved's job), same branded-email-plus-in-app-
// notification pattern as the rest of this family of routes.
export async function POST(req: NextRequest) {
  const { clientEmail, clientName, projectTitle, fileName, reply } = await req.json()

  if (!clientEmail || !reply) {
    return NextResponse.json({ error: 'Missing clientEmail or reply' }, { status: 400 })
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
        subject: `We've received your feedback${projectTitle ? ' — ' + projectTitle : ''}`,
        html: renderEmail({
          heading: 'We’ve seen your<br/>feedback.',
          intro: `Hi ${clientName || 'there'},`,
          bodyHtml: `<p style="margin:0 0 14px;">On${fileName ? ' <strong style="color:#111111;">' + fileName + '</strong>' : ' your project'}${projectTitle ? ' (' + projectTitle + ')' : ''}:</p><p style="margin:0;padding:12px 14px;background:#f6f5f3;border-radius:6px;color:#111111;">${reply}</p>`,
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
