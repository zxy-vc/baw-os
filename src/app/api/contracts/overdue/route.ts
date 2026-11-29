// BaW OS — Overdue Contracts API (Tier 2 Agent Interface)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request.
// La unidad y el ocupante se leen dentro de la org (sin embed).
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'
import { attachInOrg, CONTRACT_EMBEDS } from '@/lib/org-scoped-embed'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()

  // Get all active contracts
  const { data: contracts, error: cErr } = await supabase
    .from('contracts')
    .select('*')
    .eq('org_id', orgId)
    .eq('status', 'active')

  if (cErr) return apiError(cErr.message, 500)

  const now = new Date()
  const currentDay = now.getDate()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString()
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString()

  // Get payments for current month
  const { data: payments, error: pErr } = await supabase
    .from('payments')
    .select('contract_id, status')
    .eq('org_id', orgId)
    .gte('due_date', monthStart)
    .lte('due_date', monthEnd)
    .in('status', ['paid', 'partial'])

  if (pErr) return apiError(pErr.message, 500)

  const paidContractIds = new Set(
    (payments || []).map((p: { contract_id: string }) => p.contract_id)
  )

  // Overdue = payment_day already passed this month AND no payment recorded
  const overdue = (contracts || []).filter(
    (c: { payment_day: number; id: string }) =>
      c.payment_day <= currentDay && !paidContractIds.has(c.id)
  )

  try {
    return apiOk(await attachInOrg(supabase, orgId, overdue, CONTRACT_EMBEDS))
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}
