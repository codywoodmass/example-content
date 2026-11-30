import { NextRequest, NextResponse } from 'next/server'
import { formatTime12 } from '@/lib/time'
import { renderEmail } from '@/lib/emailTemplate'
import { emailHasAccount } from '@/lib/account'

export async function POST(req: NextRequest) {
  const { clientEmail, clientName, title, date, startTime, endTime, createdByEmail } = await req.json()

  if (!clientEmail) {
    return NextResponse.json({ error: 'Missing clientEmail' }, { status: 400 })
  }

  // Goes to whoever actually made this booking (a teammate or the account
  // owner) rather than always the main account holder — the in-app
  // notification (written separately by the caller) still targets the
  // shared account email, so everyone on the account sees it there either way.
  const emailTarget = createdByEmail || clientEmail

  const dateLabel = new Date(`${date}T12:00:00`).toLocaleDateString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long' })
  const timeLabel = `${formatTime12(startTime)} – ${formatTime12(endTime)}`
  // Confirming or requesting another time both happen inside the portal —
  // with no account yet (a hand-added clients1 row with no login) this CTA
  // would otherwise be a dead end, so send them to set one up first instead.
  const hasAccount = await emailHasAccount(emailTarget)
  const ctaUrl = hasAccount
    ? new URL('/portal/client', req.nextUrl.origin).toString()
    : new URL(`/signup?email=${encodeURIComponent(emailTarget)}`, req.nextUrl.origin).toString()
  const ctaLabel = hasAccount ? 'Open portal' : 'Set up your account'

  try {
    const resendKey = process.env.RESEND_API_KEY
    if (!resendKey) {
      return NextResponse.json({ success: true, emailSent: false, note: 'RESEND_API_KEY not configured — in-portal notification only' })
    }

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL || 'Example Content <onboarding@resend.dev>',
        to: emailTarget,
        subject: `A time has been proposed${title ? ' for ' + title : ''}`,
        html: renderEmail({
          heading: 'A time has<br/>been proposed.',
          intro: `Hi ${clientName || 'there'},`,
          bodyHtml: `<p style="margin:0;">We'd like to propose <strong style="color:#111111;">${dateLabel}</strong> at <strong style="color:#111111;">${timeLabel}</strong>${title ? ' for <strong style="color:#111111;">' + title + '</strong>' : ''}. ${hasAccount ? 'Head to your portal to confirm this time, or request another one.' : 'Set up your account below, then confirm this time or request another one from your portal.'}</p>`,
          cta: { label: ctaLabel, url: ctaUrl },
          note: hasAccount ? undefined : 'Setting up an account also brings in every other job already booked under this email.',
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
