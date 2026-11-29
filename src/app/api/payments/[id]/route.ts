// BaW OS — Single Payment API (Tier 2 Agent Interface)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request.
// Un pago de otra org responde 404. El contrato, la unidad y el ocupante se
// leen dentro de la org (sin embed).
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'
import { attachInOrg, CONTRACT_CHAIN_EMBED } from '@/lib/org-scoped-embed'
import { logEvent } from '@/lib/webhooks'

// Columnas que el caller puede modificar. Antes era update(body) crudo → un
// caller podía sobreescribir org_id/contract_id/id y mover el pago de tenant.
const PATCH_ALLOWED = new Set([
  'status', 'amount', 'amount_paid', 'rent_amount', 'water_fee', 'late_fee_amount',
  'late_fee_level', 'paid_date', 'due_date', 'method', 'payment_method', 'reference',
  'confirmed_by', 'confirmed_at', 'notes',
])

export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId, body } = caller

  const updates: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body)) {
    if (PATCH_ALLOWED.has(k)) updates[k] = v
  }
  if (Object.keys(updates).length === 0) return apiError('No hay campos válidos para actualizar', 400)

  const supabase = createServiceClient()
  const { data, error } = await supabase
    .from('payments')
    .update(updates)
    .eq('id', params.id)
    .eq('org_id', orgId)
    .select('*')
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Payment not found', 404)

  await logEvent(
    'payment.updated',
    {
      payment_id: params.id,
      changes: Object.keys(updates),
    },
    'api',
    orgId,
  )

  try {
    const [payment] = await attachInOrg(supabase, orgId, [data], [CONTRACT_CHAIN_EMBED])
    return apiOk(payment)
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}
