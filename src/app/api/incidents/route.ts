// BaW OS — Incidents API
//
// BAW-2 (#72): GET y POST son de integración. API key + org explícita validada
// por request (antes: `getOrgId()`, la org cacheada en el proceso). La unidad
// se lee dentro de la org (sin embed). El POST usa lista blanca de campos y
// valida que `unit_id` y `reported_by` sean de la org.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireAdminCaller } from '@/lib/admin-auth'
import { requireIntegrationCaller, pickAllowedFields } from '@/lib/integration-auth'
import { attachInOrg } from '@/lib/org-scoped-embed'
import { findForeignRef } from '@/lib/agents/v1/org-refs'
import { INCIDENT_FIELDS } from '@/lib/legacy-fields'
import { logEvent } from '@/lib/webhooks'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)
  const status = searchParams.get('status')
  const priority = searchParams.get('priority')

  let query = supabase
    .from('incidents')
    .select('*')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })

  if (status) query = query.eq('status', status)
  if (priority) query = query.eq('priority', priority)

  const { data, error } = await query
  if (error) return apiError(error.message, 500)

  try {
    const rows = await attachInOrg(supabase, orgId, data || [], [
      { as: 'unit', fk: 'unit_id', table: 'units', columns: 'id, number, type' },
    ])
    // Misma forma que el embed legacy `unit:units(number, type)`.
    return apiOk(
      rows.map((r) => ({ ...r, unit: r.unit ? { number: r.unit.number, type: r.unit.type } : null })),
    )
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const picked = pickAllowedFields(caller.body, INCIDENT_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values

  const supabase = createServiceClient()
  const foreign = await findForeignRef(supabase, orgId, [
    { table: 'units', id: values.unit_id as string | undefined, field: 'unit_id' },
    { table: 'occupants', id: values.reported_by as string | undefined, field: 'reported_by' },
  ])
  if (foreign) return apiError(`${foreign} not found in this organization`, 404)

  const { data, error } = await supabase
    .from('incidents')
    .insert({ ...values, org_id: orgId })
    .select()
    .single()

  if (error) return apiError(error.message, 500)

  await logEvent(
    'incident.opened',
    {
      incident_id: data.id,
      title: values.title,
      priority: values.priority,
      unit_id: values.unit_id,
    },
    'api',
    orgId,
  )

  return apiOk(data)
}

// BAW-2: DELETE solo con sesión owner/admin de la org activa (mismo criterio
// que la política RLS de borrado) y acotado a esa org (antes API key global →
// borraba por id en cualquier org).
export async function DELETE(request: NextRequest) {
  const auth = await requireAdminCaller()
  if (!auth.ok) return apiError(auth.message, auth.status)
  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  const { data: deleted, error } = await supabase
    .from('incidents')
    .delete()
    .eq('id', id)
    .eq('org_id', auth.orgId)
    .select('id')

  if (error) return apiError(error.message, 500)
  if (!deleted?.length) return apiError('Incident not found', 404)

  await logEvent('incident.deleted', { incident_id: id }, 'api', auth.orgId)

  return apiOk({ deleted: id })
}
