import { NextRequest, NextResponse } from 'next/server'
import { emailHasAccount } from '@/lib/account'

// Backs the Clients page's "Send signup invite" button — it should only
// ever show for someone who doesn't actually have portal access yet, and
// clients1.status is not that signal (see emailHasAccount's own comment:
// a hand-added client row can carry any status with no real account
// behind it at all).
export async function POST(req: NextRequest) {
  const { email } = await req.json()
  if (!email) return NextResponse.json({ error: 'Missing email' }, { status: 400 })
  const hasAccount = await emailHasAccount(email)
  return NextResponse.json({ hasAccount })
}
