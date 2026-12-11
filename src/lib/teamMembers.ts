// Plain helper with no React imports, so it can be pulled into server-side
// API routes (which use the admin client) as well as client components
// (which use the browser client) without dragging React hooks into a
// server bundle.

// Time tracking only ever belongs to Cody or Fin — never left unassigned —
// so anything auto-logged by the system (no one actively tracking it)
// still needs a real person attached.
export const STUDIO_OWNER_EMAIL = 'cody@examplecontent.co.nz'

export async function resolveTeamMemberName(client: any, email: string): Promise<string | null> {
  const { data } = await client.from('team1').select('name').ilike('email', email).maybeSingle()
  return data?.name || null
}
