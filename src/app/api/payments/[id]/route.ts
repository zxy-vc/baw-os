// BaW OS — Single Payment API (Tier 2 Agent Interface)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request.
// Un pago de otra org responde 404. El contrato, la unidad y el ocupante se
// leen dentro de la org (sin embed).
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller, readError } from '@/lib/integration-auth'
import { prepareEmbeds, CONTRACT_CHAIN_EMBED } from '@/lib/org-scoped-embed'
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

  // Lecturas ANTES de escribir: el pago debe ser de la org (404 si no) y su
  // contrato se lee ahora; tras el update no queda ninguna lectura que falle.
  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  let observedContractId: string
  try {
    const { data: existing, error: readErr } = await supabase
      .from('payments')
      .select('id, contract_id')
      .eq('id', params.id)
      .eq('org_id', orgId)
      .maybeSingle()
    if (readErr) throw new Error(readErr.message)
    if (!existing) return apiError('Payment not found', 404)
    observedContractId = existing.contract_id as string
    withChildren = await prepareEmbeds(supabase, orgId, existing, [CONTRACT_CHAIN_EMBED])
  } catch (e) {
    return readError(e)
  }

  // El update se condiciona al contrato que se leyó arriba: si otro escritor
  // movió el pago de contrato entre la lectura y este update, no se escribe
  // nada y se responde 409.
  const { data, error } = await supabase
    .from('payments')
    .update(updates)
    .eq('id', params.id)
    .eq('org_id', orgId)
    .eq('contract_id', observedContractId)
    .select('*')
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) {
    const { data: still, error: stillErr } = await supabase
      .from('payments')
      .select('id')
      .eq('id', params.id)
      .eq('org_id', orgId)
      .maybeSingle()
    if (stillErr) return readError(new Error(stillErr.message))
    return still
      ? apiError('El pago cambió mientras se editaba; no se guardó nada. Vuelve a leerlo y reintenta.', 409)
      : apiError('Payment not found', 404)
  }

  await logEvent(
    'payment.updated',
    {
      payment_id: params.id,
      changes: Object.keys(updates),
    },
    'api',
    orgId,
  )

  return apiOk(withChildren(data))
}
