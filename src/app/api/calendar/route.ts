import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { googleOAuthClient, getGoogleClients, isGoogleConnected, GOOGLE_SCOPES } from '@/lib/google'
import { nzOffset } from '@/lib/time'

// Converts a UTC instant to its NZ-local calendar date (YYYY-MM-DD) — en-CA
// formats dates in ISO order, a reliable trick for this.
function nzLocalDate(isoOrDate: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date(isoOrDate))
}

export async function GET(req: NextRequest) {
  const action = req.nextUrl.searchParams.get('action')

  if (action === 'auth_url') {
    const oauth2Client = googleOAuthClient()
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: GOOGLE_SCOPES,
      prompt: 'consent',
    })
    return NextResponse.json({ url })
  }

  if (action === 'status') {
    return NextResponse.json({ connected: await isGoogleConnected() })
  }

  const clients = await getGoogleClients()
  if (!clients) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  const { calendar } = clients

  if (action === 'availability') {
    // Accepts either a single `date` or a `from`/`to` range (e.g. a whole week) —
    // one Calendar API call either way, with results bucketed per local day.
    const dateParam = req.nextUrl.searchParams.get('date')
    const from = req.nextUrl.searchParams.get('from') || dateParam || new Date().toISOString().split('T')[0]
    const to = req.nextUrl.searchParams.get('to') || dateParam || from
    const timeMin = new Date(`${from}T00:00:00${nzOffset(from)}`).toISOString()
    const timeMax = new Date(`${to}T23:59:59${nzOffset(to)}`).toISOString()

    try {
      const events = await calendar.events.list({
        calendarId: 'primary',
        timeMin, timeMax,
        singleEvents: true,
        orderBy: 'startTime',
      })

      const busyByDate: Record<string, { start: string; end: string; title?: string }[]> = {}
      for (const e of events.data.items || []) {
        const start = e.start?.dateTime || e.start?.date
        const end = e.end?.dateTime || e.end?.date
        if (!start || !end) continue
        const localDate = nzLocalDate(start)
        if (!busyByDate[localDate]) busyByDate[localDate] = []
        busyByDate[localDate].push({ start, end, title: e.summary || undefined })
      }

      return NextResponse.json({ busyByDate, from, to })
    } catch (e: any) {
      return NextResponse.json({ error: e.message }, { status: 500 })
    }
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
}

export async function POST(req: NextRequest) {
  const clients = await getGoogleClients()
  if (!clients) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  const { calendar } = clients

  const body = await req.json()
  const { title, date, startTime, endTime, clientEmail, location, description, eventId: clientEventId, projectId } = body
  const validClientEmail = typeof clientEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail.trim()) ? clientEmail.trim() : null
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const admin = serviceKey ? createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey) : null

  // A client can add teammates to their account (the Clients page's "Team
  // members" panel / the client portal's own invite flow) — anyone active
  // there gets looped into the client's calendar invites too, not just the
  // account's own login email.
  let teamAttendees: { email: string; displayName: string }[] = []
  if (validClientEmail && admin) {
    try {
      const { data: members } = await admin.from('client_members').select('member_email, member_name').eq('account_email', validClientEmail).eq('status', 'active')
      teamAttendees = (members || [])
        .filter((m: any) => m.member_email && m.member_email.toLowerCase() !== validClientEmail.toLowerCase())
        .map((m: any) => ({ email: m.member_email, displayName: m.member_name || 'Client team' }))
    } catch (e) {
      console.error('Could not load client team members for calendar invite:', e)
    }
  }

  // The single source of truth for "does this project already have an
  // event" is the database, read right now — not whatever eventId the
  // caller's own (possibly several-seconds-stale) local state happened to
  // be holding. Editing a project's shoot date fires both a silent
  // debounced auto-sync and, if the studio then clicks "Notify client of
  // new time", an explicit sync a few seconds later; if both read a stale
  // "no event yet" at roughly the same moment, each independently inserts
  // its own event — the project ends up with several duplicate Google
  // Calendar bookings and the client gets an invite email for every one of
  // them. Re-reading here, immediately before acting, shrinks that race
  // window from ~10 seconds to a single DB round trip.
  let eventId: string | undefined = typeof clientEventId === 'string' ? clientEventId : undefined
  if (projectId && admin) {
    try {
      const { data: proj } = await admin.from('projects1').select('calendar_event_id').eq('id', projectId).maybeSingle()
      if (proj?.calendar_event_id) eventId = proj.calendar_event_id
    } catch (e) {
      console.error('Could not re-check calendar_event_id before syncing:', e)
    }
  }

  const requestBody = {
    summary: title,
    location: location || '',
    description: description || '',
    start: {
      dateTime: new Date(`${date}T${startTime}:00${nzOffset(date)}`).toISOString(),
      timeZone: 'Pacific/Auckland',
    },
    end: {
      dateTime: new Date(`${date}T${endTime}:00${nzOffset(date)}`).toISOString(),
      timeZone: 'Pacific/Auckland',
    },
    attendees: [
      { email: 'cody@examplecontent.co.nz', displayName: 'Example Content' },
      ...(validClientEmail ? [{ email: validClientEmail, displayName: 'Client' }] : []),
      ...teamAttendees,
    ],
    // No email override here on purpose — that's now handled by the
    // shoot-reminders cron (studio digest at ~6am NZT same day, client
    // reminder with weather the day before) instead of Google's native
    // per-event reminder, which fired 24h before the event's own start
    // time (i.e. a different, unpredictable hour every day) rather than a
    // fixed daily time.
    reminders: {
      useDefault: false,
      overrides: [
        { method: 'popup', minutes: 60 },
      ],
    },
  }

  try {
    // Update the existing event in place (e.g. the shoot date/time changed) when we
    // already have one, rather than creating a duplicate. If that event was since
    // deleted from the calendar, fall back to creating a fresh one.
    let event
    if (eventId) {
      try {
        event = await calendar.events.patch({ calendarId: 'primary', eventId, sendUpdates: 'all', requestBody })
      } catch (patchError: any) {
        if (patchError.code === 404 || patchError.code === 410) {
          event = await calendar.events.insert({ calendarId: 'primary', sendUpdates: 'all', requestBody })
        } else {
          throw patchError
        }
      }
    } else {
      // No known event to patch — almost always a genuinely new booking, but
      // occasionally a reschedule of a project whose calendar_event_id never
      // got saved (e.g. an older booking from before that was tracked, or one
      // created directly in Google Calendar). Left alone, that's a stray
      // event still sitting on the old date with nothing to ever clean it up —
      // exactly what happened when Kate's Admiral shoot moved from the 18th to
      // the 19th and the 18th booking kept blocking that slot. Since every
      // event this app creates uses this exact "Example Content — {title}"
      // summary, a same-titled event elsewhere on the calendar is reliably
      // the same project's stray old booking, not an unrelated one — remove
      // it before creating the real one.
      try {
        const searchMin = new Date(`${date}T00:00:00${nzOffset(date)}`)
        const searchMax = new Date(`${date}T00:00:00${nzOffset(date)}`)
        searchMin.setFullYear(searchMin.getFullYear() - 1)
        searchMax.setFullYear(searchMax.getFullYear() + 1)
        const stray = await calendar.events.list({ calendarId: 'primary', timeMin: searchMin.toISOString(), timeMax: searchMax.toISOString(), singleEvents: true, q: title })
        for (const ev of stray.data.items || []) {
          if (ev.id && ev.summary === title) await calendar.events.delete({ calendarId: 'primary', eventId: ev.id, sendUpdates: 'all' })
        }
      } catch (e) { console.error('Stray calendar event cleanup error:', e) }
      event = await calendar.events.insert({ calendarId: 'primary', sendUpdates: 'all', requestBody })
    }

    // Written back here, not left for the caller to do afterwards — the
    // caller's own save is a separate async round trip, which is exactly
    // the gap a near-simultaneous second sync could land in and still read
    // "no event yet". Saving it immediately, before responding, means the
    // very next re-check above (even one fired a moment later) sees it.
    if (projectId && admin && event.data.id !== eventId) {
      try {
        await admin.from('projects1').update({ calendar_event_id: event.data.id }).eq('id', projectId)
      } catch (e) {
        console.error('Could not save calendar_event_id after sync:', e)
      }
    }

    return NextResponse.json({ success: true, eventId: event.data.id, eventLink: event.data.htmlLink })
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const clients = await getGoogleClients()
  if (!clients) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  const { calendar } = clients

  const { eventId } = await req.json()
  if (!eventId) return NextResponse.json({ error: 'Missing eventId' }, { status: 400 })

  try {
    await calendar.events.delete({ calendarId: 'primary', eventId, sendUpdates: 'all' })
    return NextResponse.json({ success: true })
  } catch (e: any) {
    // Already gone from the calendar — treat as success, same as the patch
    // fallback above.
    if (e.code === 404 || e.code === 410) return NextResponse.json({ success: true })
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}
