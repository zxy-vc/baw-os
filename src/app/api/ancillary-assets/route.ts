// BaW OS — Ancillary Assets API (Tier 2 Agent Interface)
// Activos accesorios discretos: espectaculares, bodegas, antenas.
//
// BAW-2 (#72): GET y POST son de integración. API key + org explícita validada
// por request (antes: `getOrgId()`, la org cacheada en el proceso). El edificio
// se lee dentro de la org (sin embed). El POST usa lista blanca de campos y
// valida que `building_id` sea de la org.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireAdminCaller } from '@/lib/admin-auth'
import { requireIntegrationCaller, pickAllowedFields, rejectForeignRefs, readError } from '@/lib/integration-auth'
import { attachInOrg, prepareEmbeds, type OrgEmbed } from '@/lib/org-scoped-embed'
import { ANCILLARY_ASSET_FIELDS } from '@/lib/legacy-fields'
import { logEvent } from '@/lib/webhooks'

const BUILDING_EMBED: OrgEmbed[] = [{ as: 'building', fk: 'building_id', table: 'buildings' }]

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)
  const buildingId = searchParams.get('building_id')
  const kind = searchParams.get('kind')
  const status = searchParams.get('status')

  let query = supabase.from('ancillary_assets').select('*').eq('org_id', orgId)

  if (buildingId) query = query.eq('building_id', buildingId)
  if (kind) query = query.eq('kind', kind)
  if (status) query = query.eq('status', status)

  const { data, error } = await query.order('created_at', { ascending: false })
  if (error) return apiError(error.message, 500)

  try {
    return apiOk(await attachInOrg(supabase, orgId, data || [], BUILDING_EMBED))
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const picked = pickAllowedFields(caller.body, ANCILLARY_ASSET_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values

  if (!values.label) return apiError('label is required')

  const supabase = createServiceClient()
  const rejected = await rejectForeignRefs(supabase, orgId, [
    { table: 'buildings', id: values.building_id as string | undefined, field: 'building_id' },
  ])
  if (rejected) return rejected

  // El edificio se lee ANTES de insertar (ver prepareEmbeds).
  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  try {
    withChildren = await prepareEmbeds(supabase, orgId, values, BUILDING_EMBED)
  } catch (e) {
    return readError(e)
  }

  const { data, error } = await supabase
    .from('ancillary_assets')
    .insert({ ...values, org_id: orgId })
    .select('*')
    .single()

  if (error) return apiError(error.message, 500)

  await logEvent(
    'ancillary_asset.created',
    {
      asset_id: data.id,
      kind: data.kind,
      building_id: data.building_id,
    },
    'api',
    orgId,
  )

  return apiOk(withChildren(data))
}

// BAW-2: DELETE solo con sesión owner/admin de la org activa y acotado a esa
// org (antes API key global → borraba activos de cualquier org por id).
//
// El borrado FÍSICO queda deshabilitado: las FKs son por id (no por (org_id,
// id)) y ancillary_charges.asset_id lo referencia con ON DELETE SET NULL, así
// que borrar una fila propia podía borrar o modificar filas de OTRA org
// (también de forma transitiva y en carrera con inserciones concurrentes). Sin
// una migración que lo haga atómico no hay forma segura de garantizarlo → id
// ajeno 404 (sin revelar existencia), id propio 409 con la alternativa: cambiar
// su status a 'inactive' o 'ended'.
export async function DELETE(request: NextRequest) {
  const auth = await requireAdminCaller()
  if (!auth.ok) return apiError(auth.message, auth.status)
  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  const { data: existing } = await supabase
    .from('ancillary_assets')
    .select('id')
    .eq('id', id)
    .eq('org_id', auth.orgId)
    .maybeSingle()
  if (!existing) return apiError('Asset not found', 404)

  return apiError('No se puede eliminar un activo. Cámbialo a Inactivo o Terminado en su lugar.', 409)
}
