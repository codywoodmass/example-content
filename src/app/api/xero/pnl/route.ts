import { NextRequest, NextResponse } from 'next/server'
import { requireStudioUser, getValidXeroToken, xeroFetch } from '@/lib/xero'
import { toDateStr, cellValue, parseSection, getOutstandingInvoices, getRecentPayments, getRevenueByClient, getDraftInvoices } from '@/lib/xeroReports'

// Xero's ProfitAndLoss report defaults to the CURRENT MONTH when called with no
// date params, not the financial year to date as its own UI report implies — an
// explicit fromDate is required to get YTD. The organisation's actual financial
// year end (which isn't always 31 Mar) tells us where "year to date" starts.
async function getFinancialYearStart(accessToken: string, tenantId: string): Promise<string> {
  const now = new Date()
  try {
    const { ok, data } = await xeroFetch(accessToken, tenantId, '/api.xro/2.0/Organisation')
    const org = data?.Organisations?.[0]
    const endMonth = org?.FinancialYearEndMonth
    const endDay = org?.FinancialYearEndDay
    if (ok && endMonth && endDay) {
      const thisYearEnd = new Date(now.getFullYear(), endMonth - 1, endDay)
      const mostRecentEnd = now <= thisYearEnd ? new Date(now.getFullYear() - 1, endMonth - 1, endDay) : thisYearEnd
      const start = new Date(mostRecentEnd)
      start.setDate(start.getDate() + 1)
      return toDateStr(start)
    }
  } catch (e) {
    console.error('Xero organisation fetch error:', e)
  }
  // Fallback if the organisation lookup fails: NZ standard fiscal year, 1 Apr - 31 Mar.
  const year = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1
  return `${year}-04-01`
}

// A multi-period report has one column per month instead of one YTD column — each
// row's Cells run [label, period1, period2, ...]. Pulls the revenue and net profit
// totals out of that shape into a simple per-month series for the monthly chart.
//
// Xero returns those columns NEWEST FIRST (this month, last month, ... 11 months
// ago). Everything downstream treats the series as oldest-first — slice(-6) for
// "the last six months", the final entry for "this month" — so the series is put
// into date order here, once, before it leaves the API. Without this the chart
// showed Jan–Jun and "this month" was really January.
function parseMonthly(reportRows: any[]) {
  const header = reportRows.find((r: any) => r.RowType === 'Header')
  const periodDates: (Date | null)[] = (header?.Cells || []).slice(1).map((c: any) => {
    const d = new Date(c.Value)
    return Number.isNaN(d.getTime()) ? null : d
  })
  const periodLabels: string[] = (header?.Cells || []).slice(1).map((c: any, i: number) => {
    const d = periodDates[i]
    return d ? d.toLocaleDateString('en-NZ', { month: 'short', year: 'numeric' }) : c.Value
  })
  const toNumbers = (cells: any[]) => cells.slice(1).map((c: any) => { const raw = typeof c?.Value === 'string' ? c.Value.replace(/,/g, '') : c?.Value; const n = parseFloat(raw); return Number.isFinite(n) ? n : 0 })
  const addInto = (acc: number[], nums: number[]) => acc.length ? acc.map((v, i) => v + (nums[i] || 0)) : nums

  let revenueByPeriod: number[] = []
  let costsByPeriod: number[] = []
  let netByPeriod: number[] | null = null
  const isNetRow = (r: any) => { const label = (r?.Cells?.[0]?.Value || '').toLowerCase(); return r?.RowType === 'Row' && (label.includes('net profit') || label.includes('net income')) }
  for (const row of reportRows) {
    if (isNetRow(row)) { netByPeriod = toNumbers(row.Cells); continue }
    if (row.RowType !== 'Section') continue
    const title = (row.Title || '').toLowerCase()
    const summaryRow = (row.Rows || []).find((r: any) => r.RowType === 'SummaryRow')
    // A P&L can have more than one income-ish section (e.g. "Trading Income"
    // plus a separate "Other Income" for interest etc) — sum every match
    // instead of letting the last one found overwrite the rest, which was
    // previously collapsing revenue down to whichever tiny section came last.
    if (title.includes('income') || title.includes('revenue') || title.includes('trading')) {
      if (summaryRow) revenueByPeriod = addInto(revenueByPeriod, toNumbers(summaryRow.Cells))
    } else if (title.includes('cost of') || title.includes('expense')) {
      if (summaryRow) costsByPeriod = addInto(costsByPeriod, toNumbers(summaryRow.Cells))
    }
    // Xero puts "Net Profit" inside its own untitled Section, not as a
    // top-level Row — it was only ever looked for at the top level, so net
    // was always 0 and "costs" (revenue − net) silently became revenue.
    for (const r of row.Rows || []) if (isNetRow(r)) netByPeriod = toNumbers(r.Cells)
  }
  const series = periodLabels.map((label, i) => {
    const revenue = revenueByPeriod[i] || 0
    const costs = costsByPeriod[i] || 0
    const net = netByPeriod ? (netByPeriod[i] || 0) : revenue - costs
    return { label, date: periodDates[i], revenue, net }
  })
  // Oldest first. If Xero ever sent headers we can't parse as dates, fall back
  // to its documented newest-first column order and just reverse it.
  if (series.every(m => m.date)) series.sort((a, b) => a.date!.getTime() - b.date!.getTime())
  else series.reverse()
  // month ('YYYY-MM') lets the Time Tracking page line Xero's costs up
  // against hours logged in the same calendar month.
  return series.map(({ date, ...m }) => ({ ...m, month: date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}` : null }))
}

// Just the monthly series — the Time Tracking page only needs monthly costs,
// not the YTD breakdown, invoices or 6 cash-flow calls the Finance tab does.
async function loadMonthlyOnly(accessToken: string, tenantId: string) {
  const res = await xeroFetch(accessToken, tenantId, `/api.xro/2.0/Reports/ProfitAndLoss?periods=11&timeframe=MONTH`)
  if (!res.ok) return { ok: false as const, status: res.status, data: res.data }
  return { ok: true as const, body: { connected: true, monthly: parseMonthly(res.data?.Reports?.[0]?.Rows || []) } }
}

// BankSummary has no periods/timeframe param (unlike ProfitAndLoss) — only
// fromDate/toDate for a single range — so a 6-month view means one call per
// month. Its SummaryRow already totals cash received/spent across every bank
// account in the org, which is exactly what "all accounts combined" needs.
function parseBankSummaryTotals(rows: any[]): { cashIn: number; cashOut: number } {
  for (const row of rows) {
    if (row.RowType === 'Section') {
      const summaryRow = (row.Rows || []).find((r: any) => r.RowType === 'SummaryRow')
      if (summaryRow) {
        const cashIn = parseFloat(summaryRow.Cells?.[2]?.Value)
        const cashOut = parseFloat(summaryRow.Cells?.[3]?.Value)
        return { cashIn: Number.isFinite(cashIn) ? cashIn : 0, cashOut: Number.isFinite(cashOut) ? Math.abs(cashOut) : 0 }
      }
    }
  }
  return { cashIn: 0, cashOut: 0 }
}

async function getCashFlow(accessToken: string, tenantId: string, monthCount: number) {
  const now = new Date()
  const months = Array.from({ length: monthCount }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - (monthCount - 1 - i), 1)
    const start = new Date(d.getFullYear(), d.getMonth(), 1)
    const end = new Date(d.getFullYear(), d.getMonth() + 1, 0)
    return { label: d.toLocaleDateString('en-NZ', { month: 'short', year: 'numeric' }), from: toDateStr(start), to: toDateStr(end) }
  })
  return Promise.all(months.map(async m => {
    try {
      const res = await xeroFetch(accessToken, tenantId, `/api.xro/2.0/Reports/BankSummary?fromDate=${m.from}&toDate=${m.to}`)
      const totals = res.ok ? parseBankSummaryTotals(res.data?.Reports?.[0]?.Rows || []) : { cashIn: 0, cashOut: 0 }
      return { label: m.label, ...totals }
    } catch {
      return { label: m.label, cashIn: 0, cashOut: 0 }
    }
  }))
}

// Runs the whole report fetch with a given token. Pulled out of the handler so a
// 401 (our cached expires_at said the token was fine, but Xero disagrees — e.g. it
// was invalidated on Xero's side, or lost a refresh-token rotation race) can force
// a real refresh and retry the entire thing once, instead of returning a dead-end
// "Xero report request failed" that would just repeat on every reload until
// expires_at happened to catch up.
async function loadReport(accessToken: string, tenantId: string, months: number) {
  // The monthly breakdown, cash flow (6 calls) and outstanding invoices don't
  // depend on the financial-year start date, so kick them off immediately instead
  // of waiting on the main YTD report — this alone roughly halves wall-clock time
  // since cash flow's 6 Xero calls were previously the slowest link in a fully
  // sequential chain.
  // Xero's ProfitAndLoss report only accepts periods 1-11 for timeframe=MONTH —
  // periods=12 (tried briefly, for a clean 13-month "same month last year"
  // lookback) gets rejected outright by Xero, which silently emptied this
  // whole panel. 11 is the real ceiling, giving 12 data points (this month +
  // 11 trailing) — one short of a full year-ago comparison, which the client
  // already guards for (n >= 13) rather than showing a wrong number.
  const monthlyPromise = xeroFetch(accessToken, tenantId, `/api.xro/2.0/Reports/ProfitAndLoss?periods=11&timeframe=MONTH`)
    .then(res => res.ok ? parseMonthly(res.data?.Reports?.[0]?.Rows || []) : [])
    .catch((e) => { console.error('Xero monthly P&L error:', e); return [] })
  const cashFlowPromise = getCashFlow(accessToken, tenantId, months)
    .catch((e) => { console.error('Xero cash flow error:', e); return [] })
  const outstandingPromise = getOutstandingInvoices(accessToken, tenantId)
  const recentPaymentsPromise = getRecentPayments(accessToken, tenantId)
  const draftInvoicesPromise = getDraftInvoices(accessToken, tenantId)

  const fyStart = await getFinancialYearStart(accessToken, tenantId)
  const todayStr = toDateStr(new Date())
  const revenueByClientPromise = getRevenueByClient(accessToken, tenantId, fyStart, todayStr)
  const { ok, status, data } = await xeroFetch(accessToken, tenantId, `/api.xro/2.0/Reports/ProfitAndLoss?fromDate=${fyStart}&toDate=${todayStr}`)
  if (!ok) {
    console.error('Xero P&L report error:', status, JSON.stringify(data))
    return { ok: false as const, status, data }
  }

  const rows: any[] = data?.Reports?.[0]?.Rows || []
  let revenue = { items: [] as any[], total: 0 }
  let expenses = { items: [] as any[], total: 0 }
  let netProfit = 0

  for (const row of rows) {
    if (row.RowType === 'Section') {
      const title = (row.Title || '').toLowerCase()
      const parsed = parseSection(row)
      if (title.includes('income') || title.includes('revenue') || title.includes('trading')) {
        revenue.items.push(...parsed.items)
        revenue.total += parsed.total
      }
      else if (title.includes('expense') || title.includes('cost of')) {
        expenses.items.push(...parsed.items)
        expenses.total += parsed.total
      }
    }
    if (row.RowType === 'Row') {
      const label = (row.Cells?.[0]?.Value || '').toLowerCase()
      const amount = cellValue(row.Cells, row.Cells.length - 1)
      if (label.includes('net profit') || label.includes('net income') && typeof amount === 'number') netProfit = amount
    }
  }
  if (!netProfit) netProfit = revenue.total - expenses.total

  const [monthly, cashFlow, outstandingInvoices, recentPayments, revenueByClient, draftInvoices] = await Promise.all([monthlyPromise, cashFlowPromise, outstandingPromise, recentPaymentsPromise, revenueByClientPromise, draftInvoicesPromise])

  return {
    ok: true as const,
    body: {
      connected: true,
      reportDate: data?.Reports?.[0]?.ReportDate,
      revenueTotal: revenue.total,
      expensesTotal: expenses.total,
      netProfit,
      revenueBreakdown: revenue.items,
      expensesBreakdown: expenses.items,
      monthly,
      cashFlow,
      outstandingInvoices,
      recentPayments: recentPayments.items,
      recentPaymentsError: recentPayments.error,
      revenueByClient,
      draftInvoices,
    },
  }
}

export async function GET(req: NextRequest) {
  const auth = await requireStudioUser(req)
  if (!auth.ok) return auth.response

  let token = await getValidXeroToken(auth.supabase)
  if (!token) return NextResponse.json({ connected: false })

  const monthsParam = parseInt(req.nextUrl.searchParams.get('months') || '6', 10)
  const months = [3, 6, 12].includes(monthsParam) ? monthsParam : 6

  const monthlyOnly = req.nextUrl.searchParams.get('monthlyOnly') === '1'
  const run = (accessToken: string, tenantId: string): Promise<any> => monthlyOnly ? loadMonthlyOnly(accessToken, tenantId) : loadReport(accessToken, tenantId, months)

  let result = await run(token.accessToken, token.tenantId)
  if (!result.ok && result.status === 401) {
    token = await getValidXeroToken(auth.supabase, true)
    if (!token) return NextResponse.json({ connected: false, staleConnection: true })
    result = await run(token.accessToken, token.tenantId)
  }
  if (!result.ok) {
    const data = result.data as any
    const detail = data?.Message || data?.Detail || data?.Title
    return NextResponse.json({ connected: true, error: detail ? `Xero report request failed: ${detail}` : `Xero report request failed (status ${result.status})` }, { status: result.status })
  }

  return NextResponse.json(result.body)
}
