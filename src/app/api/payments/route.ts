// BaW OS — Payments API (Tier 2 Agent Interface)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request
// (antes: `getOrgId()`, la org cacheada en el proceso). El contrato, la unidad y
// el ocupante se leen dentro de la org (sin embed). El POST exige que el
// contrato sea de la org: antes insertaba un pago propio colgado de un contrato
// ajeno.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller, rejectForeignRefs, readError } from '@/lib/integration-auth'
import { attachInOrg, prepareEmbeds, CONTRACT_CHAIN_EMBED } from '@/lib/org-scoped-embed'
import { logEvent } from '@/lib/webhooks'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()

  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString()
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString()

  const { data, error } = await supabase
    .from('payments')
    .select('*')
    .eq('org_id', orgId)
    .gte('due_date', monthStart)
    .lte('due_date', monthEnd)
    .order('due_date')

  if (error) return apiError(error.message, 500)

  try {
    return apiOk(await attachInOrg(supabase, orgId, data || [], [CONTRACT_CHAIN_EMBED]))
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId, body } = caller

  const { contract_id, amount, method, reference } = body
  if (!contract_id || !amount) {
    return apiError('contract_id and amount are required')
  }

  const supabase = createServiceClient()
  const rejected = await rejectForeignRefs(supabase, orgId, [
    { table: 'contracts', id: contract_id as string, field: 'contract_id' },
  ])
  if (rejected) return rejected

  // El contrato (con su unidad y su ocupante) se lee ANTES de insertar. Si esa
  // lectura falla no se registra ningún pago, y una vez insertado ya no queda
  // ninguna lectura que pueda responder 500.
  // OJO: esto NO hace idempotente el POST. Si falla el insert mismo, o se
  // pierde su respuesta, el resultado es desconocido: hay que conciliar antes
  // de repetirlo (igual que en main).
  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  try {
    withChildren = await prepareEmbeds(supabase, orgId, { contract_id }, [CONTRACT_CHAIN_EMBED])
  } catch (e) {
    return readError(e)
  }

  const { data, error } = await supabase
    .from('payments')
    .insert({
      org_id: orgId,
      contract_id,
      amount,
      amount_paid: amount,
      due_date: new Date().toISOString().split('T')[0],
      paid_date: new Date().toISOString().split('T')[0],
      status: 'paid',
      method: method || 'transfer',
      reference: reference || null,
    })
    .select('*')
    .single()

  if (error) return apiError(error.message, 500)

  await logEvent(
    'payment.received',
    {
      payment_id: data.id,
      contract_id,
      amount,
      method: method || 'transfer',
    },
    'api',
    orgId,
  )

  return apiOk(withChildren(data))
}
