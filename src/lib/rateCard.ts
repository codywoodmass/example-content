// Cody's own rate card for "what should we charge" — shared between the
// project modal's Suggested charge calculator and the Time Tracking page's
// cost-fallback logic, so the two never drift apart.
export const TIME_PHASES = ['Pre-Production', 'Shooting', 'Editing']
export const HOURLY_RATES: Record<string, number> = { 'Pre-Production': 50, 'Shooting': 175, 'Editing': 100 }
export const TRAVEL_RATE_PER_KM = 1.17

// Rate-card total for a job: logged hours per phase at their rate, plus
// travel and any one-off pre-production spend (flights, permits, hire —
// costs that aren't hourly studio time). Used both for the "Suggested
// charge" box and as the placeholder $ value for a project that hasn't
// been priced yet.
export function computeSuggestedCost(entries: { phase: string; hours: number }[], travelKm: number | null | undefined, preProductionCost: number | null | undefined): number {
  const hoursByPhase: Record<string, number> = {}
  entries.forEach(e => { hoursByPhase[e.phase] = (hoursByPhase[e.phase] || 0) + (Number(e.hours) || 0) })
  const phaseCost = TIME_PHASES.reduce((s, phase) => s + (hoursByPhase[phase] || 0) * (HOURLY_RATES[phase] || 0), 0)
  const travelCost = (travelKm || 0) * TRAVEL_RATE_PER_KM
  return phaseCost + travelCost + (preProductionCost || 0)
}
