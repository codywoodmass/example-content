import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

// Lets the client portal's booking calendar block out times the studio
// already has committed, without exposing any other client's name, address
// or job details — just the bare start/end windows, read with the service
// role since a client's own RLS access can't see other clients' rows.
export async function GET(req: NextRequest) {
  const date = req.nextUrl.searchParams.get('date')
  if (!date) return NextResponse.json({ error: 'Missing date' }, { status: 400 })

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!serviceKey) return NextResponse.json({ busy: [] })
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey)

  const busy: { start: string; end: string }[] = []

  const { data: projects } = await admin.from('projects1').select('shoot_window_start, shoot_window_end').eq('shoot_date', date).eq('archived', false)
  ;(projects || []).forEach((p: any) => {
    if (p.shoot_window_start && p.shoot_window_end) busy.push({ start: p.shoot_window_start, end: p.shoot_window_end })
  })

  // Only bookings that are actually locked in — a 'date_proposed' time is
  // just the studio's offer, still awaiting the client's own confirmation,
  // so it doesn't hold the slot against other clients; 'meeting_booked' does
  // block, since that's the studio directly booking the meeting onto the
  // calendar itself rather than proposing a time and waiting on a reply.
  const { data: bookings } = await admin.from('bookings1').select('proposed_date, proposed_start_time, proposed_end_time').eq('proposed_date', date).in('status', ['confirmed', 'meeting_booked'])
  ;(bookings || []).forEach((b: any) => {
    if (!b.proposed_start_time) return
    const [h, m] = b.proposed_start_time.split(':').map(Number)
    const end = b.proposed_end_time || `${String((h + 2) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`
    busy.push({ start: b.proposed_start_time, end })
  })

  return NextResponse.json({ busy })
}
