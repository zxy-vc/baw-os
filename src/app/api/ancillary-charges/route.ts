// BaW OS — Ancillary Charges API (Tier 2 Agent Interface)
// Cargos accesorios (estacionamiento extra, espectaculares) SIEMPRE ligados a
// un contrato. La generación automática en cobranza vive en el cron (PR B3).
//
// BAW-2 (#72): GET y POST son de integración (API key + org explícita validada
// por request). El DELETE lo usan la página /ancillary-charges (sesión de un
// miembro) y las integraciones: con API key ya no cae a "la org más antigua"
// (`getOrgIdAsync()`), exige org explícita. El contrato y el activo se leen
// dentro de la org (sin embed). El POST usa lista blanca de campos y valida que
// todas sus referencias sean de la org.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import {
  requireIntegrationCaller,
  requireSessionOrIntegrationCaller,
  pickAllowedFields,
  rejectForeignRefs,
  readError,
} from '@/lib/integration-auth'
import { attachInOrg, prepareEmbeds, CONTRACT_CHAIN_EMBED, type OrgEmbed } from '@/lib/org-scoped-embed'
import { ANCILLARY_CHARGE_FIELDS } from '@/lib/legacy-fields'
import { logEvent } from '@/lib/webhooks'

const CHARGE_EMBEDS: OrgEmbed[] = [
  CONTRACT_CHAIN_EMBED,
  { as: 'asset', fk: 'asset_id', table: 'ancillary_assets' },
]

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)
  const contractId = searchParams.get('contract_id')
  const kind = searchParams.get('kind')
  const status = searchParams.get('status')

  let query = supabase.from('ancillary_charges').select('*').eq('org_id', orgId)

  if (contractId) query = query.eq('contract_id', contractId)
  if (kind) query = query.eq('kind', kind)
  if (status) query = query.eq('status', status)

  const { data, error } = await query.order('created_at', { ascending: false })
  if (error) return apiError(error.message, 500)

  try {
    return apiOk(await attachInOrg(supabase, orgId, data || [], CHARGE_EMBEDS))
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const picked = pickAllowedFields(caller.body, ANCILLARY_CHARGE_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values

  // Invariante: todo cargo accesorio cuelga de un contrato.
  if (!values.contract_id) return apiError('contract_id is required')
  if (!values.kind) return apiError('kind is required')
  if (values.amount === undefined || values.amount === null) return apiError('amount is required')

  const supabase = createServiceClient()
  const rejected = await rejectForeignRefs(supabase, orgId, [
    { table: 'contracts', id: values.contract_id as string, field: 'contract_id' },
    { table: 'ancillary_assets', id: values.asset_id as string | undefined, field: 'asset_id' },
    { table: 'buildings', id: values.building_id as string | undefined, field: 'building_id' },
    { table: 'units', id: values.unit_id as string | undefined, field: 'unit_id' },
  ])
  if (rejected) return rejected

  // Contrato y activo se leen ANTES de insertar (ver prepareEmbeds).
  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  try {
    withChildren = await prepareEmbeds(supabase, orgId, values, CHARGE_EMBEDS)
  } catch (e) {
    return readError(e)
  }

  const { data, error } = await supabase
    .from('ancillary_charges')
    .insert({ ...values, org_id: orgId })
    .select('*')
    .single()

  if (error) return apiError(error.message, 500)

  await logEvent(
    'ancillary_charge.created',
    {
      charge_id: data.id,
      contract_id: data.contract_id,
      kind: data.kind,
      amount: data.amount,
      cadence: data.cadence,
    },
    'api',
    orgId,
  )

  return apiOk(withChildren(data))
}

export async function DELETE(request: NextRequest) {
  // Doble plano de auth: sesión de un miembro de la org (la página
  // /ancillary-charges) o API key + org explícita. En ambos casos el delete
  // queda acotado a la org del caller.
  const caller = await requireSessionOrIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  const { data: deleted, error } = await supabase
    .from('ancillary_charges')
    .delete()
    .eq('id', id)
    .eq('org_id', orgId)
    .select('id')

  if (error) return apiError(error.message, 500)
  // Antes respondía "deleted" aunque el id no existiera o fuera de otra org.
  if (!deleted?.length) return apiError('Charge not found', 404)

  await logEvent('ancillary_charge.deleted', { charge_id: id }, 'api', orgId)

  return apiOk({ deleted: id })
}
