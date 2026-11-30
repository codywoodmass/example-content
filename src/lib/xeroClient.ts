import { supabase } from './supabase'

// Attaches the current studio user's Supabase access token so /api/xero/* routes
// can verify the caller server-side (see requireStudioUser in src/lib/xero.ts).
//
// getSession() only returns whatever's cached client-side — it doesn't force a
// refresh. Supabase's own background timer normally renews it before expiry,
// but that timer runs on the page's JS clock and can fall behind in a window
// that's left open and backgrounded for a long stretch (installed desktop-app
// windows especially, since people tend to just leave them running rather
// than closing/reopening like a browser tab). An expired access_token here
// doesn't look like an auth problem to the caller — requireStudioUser just
// 401s, which this module's callers surface as a generic "Xero sync failed",
// even though it has nothing to do with Xero. So: refresh first whenever the
// cached session is at or past expiry, same as if it had just been renewed
// on schedule.
export async function xeroAuthedFetch(path: string, options: RequestInit = {}) {
  let { data: { session } } = await supabase.auth.getSession()
  if (session && session.expires_at !== undefined && session.expires_at * 1000 - Date.now() < 60_000) {
    const { data: refreshed } = await supabase.auth.refreshSession()
    if (refreshed.session) session = refreshed.session
  }
  return fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
      Authorization: `Bearer ${session?.access_token || ''}`,
    },
  })
}
