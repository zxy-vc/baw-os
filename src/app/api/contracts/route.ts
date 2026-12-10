// BaW OS — Contracts API (Tier 2 Agent Interface)
//
// BAW-2 (#72): GET y POST son de integración. API key + org explícita validada
// por request (antes: `getOrgId()`, la org cacheada en el proceso). La unidad y
// el ocupante se leen dentro de la org (sin embed). El POST usa lista blanca de
// campos y valida que las referencias sean de la org.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireAdminCaller } from '@/lib/admin-auth'
import { requireIntegrationCaller, pickAllowedFields, rejectForeignRefs, readError } from '@/lib/integration-auth'
import { attachInOrg, prepareEmbeds, CONTRACT_EMBEDS } from '@/lib/org-scoped-embed'
import { CONTRACT_FIELDS } from '@/lib/legacy-fields'
import { logEvent } from '@/lib/webhooks'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)
  const status = searchParams.get('status')

  let query = supabase.from('contracts').select('*').eq('org_id', orgId)

  if (status === 'active') {
    query = query.eq('status', 'active')
  } else if (status === 'overdue') {
    // Filter active contracts; overdue logic applied below
    query = query.eq('status', 'active')
  } else if (status) {
    query = query.eq('status', status)
  }

  const { data, error } = await query.order('created_at', { ascending: false })
  if (error) return apiError(error.message, 500)

  let contracts = data || []
  if (status === 'overdue') {
    const currentDay = new Date().getDate()
    contracts = contracts.filter((c: { payment_day: number }) => c.payment_day < currentDay)
  }

  try {
    return apiOk(await attachInOrg(supabase, orgId, contracts, CONTRACT_EMBEDS))
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const picked = pickAllowedFields(caller.body, CONTRACT_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values

  const supabase = createServiceClient()
  const rejected = await rejectForeignRefs(supabase, orgId, [
    { table: 'units', id: values.unit_id as string | undefined, field: 'unit_id' },
    { table: 'occupants', id: values.occupant_id as string | undefined, field: 'occupant_id' },
    { table: 'occupants', id: values.payer_occupant_id as string | undefined, field: 'payer_occupant_id' },
  ])
  if (rejected) return rejected

  // Unidad y ocupante se leen ANTES de insertar: tras el insert no queda
  // ninguna lectura que pueda convertir un contrato ya creado en un 500.
  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  try {
    withChildren = await prepareEmbeds(supabase, orgId, values, CONTRACT_EMBEDS)
  } catch (e) {
    return readError(e)
  }

  const { data, error } = await supabase
    .from('contracts')
    .insert({ ...values, org_id: orgId })
    .select('*')
    .single()

  if (error) return apiError(error.message, 500)

  await logEvent(
    'contract.created',
    {
      contract_id: data.id,
      unit_id: data.unit_id ?? null,
      occupant_id: data.occupant_id ?? null,
      // `rent` es la llave que lee la bandeja de notificaciones.
      rent: data.monthly_amount ?? null,
    },
    'api',
    orgId,
  )

  return apiOk(withChildren(data))
}

// BAW-2: DELETE solo con sesión owner/admin de la org activa y acotado a esa
// org (antes API key global → borraba contratos de cualquier org por id).
//
// El borrado FÍSICO queda deshabilitado: las FKs son por id (no por (org_id,
// id)) y ancillary_charges / stay_occupants lo referencian con ON DELETE
// CASCADE (y de ahí payments.ancillary_charge_id con SET NULL), así que borrar
// una fila propia podía borrar o modificar filas de OTRA org (también de forma
// transitiva y en carrera con inserciones concurrentes). Sin una migración que
// lo haga atómico no hay forma segura de garantizarlo → id ajeno 404 (sin
// revelar existencia), id propio 409 con la alternativa: archivar vía POST
// /api/lifecycle { entity: 'contract', action: 'archive' }.
export async function DELETE(request: NextRequest) {
  const auth = await requireAdminCaller()
  if (!auth.ok) return apiError(auth.message, auth.status)
  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  const { data: existing } = await supabase
    .from('contracts')
    .select('id')
    .eq('id', id)
    .eq('org_id', auth.orgId)
    .maybeSingle()
  if (!existing) return apiError('Contract not found', 404)

  return apiError('No se puede eliminar un contrato. Archívalo en su lugar (Ciclo de vida → Archivar).', 409)
}
