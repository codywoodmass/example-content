import { supabase } from '@/lib/supabase'

// Field labels tracked on a project's History tab — whatever's edited through
// any of the save paths (dashboard quick-edit, the full project modal, etc.)
// gets diffed against the pre-save row and logged as one entry.
export const HISTORY_TRACKED_FIELDS: Record<string, string> = {
  title: 'Title', client: 'Client', email: 'Email', category: 'Category', address: 'Address',
  stage: 'Stage', shoot_date: 'Shoot date', drive_url: 'Drive link', amount: 'Amount',
}

export async function logProjectFieldChanges(projectId: string, before: any, after: any, actor: string | null) {
  if (!before) return
  const changed = Object.keys(HISTORY_TRACKED_FIELDS).filter(k => (before[k] ?? null) !== (after[k] ?? null) && k in after)
  if (changed.length === 0) return
  const description = changed.map(k => `${HISTORY_TRACKED_FIELDS[k]} changed from "${before[k] || '—'}" to "${after[k] || '—'}"`).join('; ')
  await supabase.from('project_history').insert({ project_id: projectId, event_type: 'updated', description, actor })
}

export async function logProjectEvent(projectId: string, eventType: string, description: string, actor: string | null) {
  await supabase.from('project_history').insert({ project_id: projectId, event_type: eventType, description, actor })
}
