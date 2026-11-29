// BaW OS — Ancillary Charges API (Tier 2 Agent Interface)
// Cargos accesorios (estacionamiento extra, espectaculares) SIEMPRE ligados a
// un contrato. La generación automática en cobranza vive en el cron (PR B3).
//
// BAW-2 (#72): GET y POST son de integración (API key + org explícita validada
// por request). El contrato y el activo se leen dentro de la org (sin embed).
// El POST usa lista blanca de campos y valida que todas sus referencias sean de
// la org. El DELETE ya no borra y el PATCH cambia el status (#193, ver abajo).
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

const CHARGE_STATUSES = ['active', 'inactive', 'ended'] as const

// BAW-2 (#193): cambiar el status de un cargo. Es la alternativa al borrado:
// "terminar" un cargo (status 'ended') lo saca de la cobranza y conserva su
// historial y los pagos que generó.
//
// La escritura va por el SERVIDOR a propósito. La página lo hacía con el
// cliente de Supabase del navegador, pero la política RLS de la tabla no exige
// membresía ACTIVA ni conoce la org activa del usuario. Aquí aplica lo mismo
// que tenía el DELETE: miembro activo de la org activa (o API key + org
// explícita), y el update acotado a esa org.
export async function PATCH(request: NextRequest) {
  const caller = await requireSessionOrIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const { searchParams } = new URL(request.url)
  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  // Solo `status`: el resto de la edición del cargo no pasa por esta ruta.
  const picked = pickAllowedFields(caller.body, ['status'])
  if (!picked.ok) return picked.response
  const status = picked.values.status
  if (typeof status !== 'string' || !(CHARGE_STATUSES as readonly string[]).includes(status)) {
    return apiError(`status inválido (${CHARGE_STATUSES.join(', ')})`)
  }

  const supabase = createServiceClient()
  const { data: existing, error: readErr } = await supabase
    .from('ancillary_charges')
    .select('id, status')
    .eq('id', id)
    .eq('org_id', orgId)
    .maybeSingle()
  // Un id mal formado (22P02) es «no encontrado»; otro error es del servicio.
  if (readErr && readErr.code !== '22P02') return readError(new Error(readErr.message))
  if (readErr || !existing) return apiError('Charge not found', 404)

  const { data, error } = await supabase
    .from('ancillary_charges')
    .update({ status })
    .eq('id', id)
    .eq('org_id', orgId)
    .select('id, status')
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Charge not found', 404)

  if (existing.status !== status) {
    await logEvent('ancillary_charge.status_changed', { charge_id: id, from: existing.status, to: status }, 'api', orgId)
  }

  return apiOk({ id: data.id, status: data.status })
}

// BAW-2 (#193): el borrado FÍSICO queda deshabilitado, con el mismo criterio que
// #166 (contracts, contacts, ancillary-assets) y #185 (lifecycle).
// `payments.ancillary_charge_id` referencia este cargo con ON DELETE SET NULL y
// las FKs son por id, no por (org_id, id): borrar un cargo propio desligaba los
// pagos generados a partir de él, también los de otra org si alguno le apuntaba.
// Sin una migración que lo haga atómico no hay forma segura de garantizarlo →
// id ajeno 404 (sin revelar existencia), id propio 409 con la alternativa:
// cambiar su status a 'ended' o 'inactive'. Lo llaman la página
// /ancillary-charges (sesión de miembro) y las integraciones (API key + org).
export async function DELETE(request: NextRequest) {
  const caller = await requireSessionOrIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  const { data: existing, error } = await supabase
    .from('ancillary_charges')
    .select('id')
    .eq('id', id)
    .eq('org_id', orgId)
    .maybeSingle()
  // Un id mal formado (22P02) es «no encontrado»; otro error es del servicio.
  if (error && error.code !== '22P02') return readError(new Error(error.message))
  if (error || !existing) return apiError('Charge not found', 404)

  return apiError(
    "No se puede eliminar un cargo accesorio. Cámbialo a Terminado o Inactivo en su lugar (PATCH con { status: 'ended' }).",
    409,
  )
}
