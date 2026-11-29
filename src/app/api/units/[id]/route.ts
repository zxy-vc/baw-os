// BaW OS — Single Unit API (Tier 2 Agent Interface)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request.
// Una unidad de otra org responde 404. El PATCH usa lista blanca de campos
// (antes `update(body)`: aceptaba archived_at, building_id de otra org, etc.).
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller, pickAllowedFields } from '@/lib/integration-auth'
import { findForeignRef } from '@/lib/agents/v1/org-refs'
import { UNIT_FIELDS } from '@/lib/legacy-fields'

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()

  const { data, error } = await supabase
    .from('units')
    .select('*')
    .eq('id', params.id)
    .eq('org_id', orgId)
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Unit not found', 404)
  return apiOk(data)
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  // El id va en la ruta; uno en el body nunca lo cambia (se descarta, como antes).
  const { id: _ignored, ...updates } = caller.body
  void _ignored
  const picked = pickAllowedFields(updates, UNIT_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values
  if (Object.keys(values).length === 0) return apiError('No valid fields to update')

  const supabase = createServiceClient()
  const foreign = await findForeignRef(supabase, orgId, [
    { table: 'buildings', id: values.building_id as string | undefined, field: 'building_id' },
  ])
  if (foreign) return apiError(`${foreign} not found in this organization`, 404)

  const { data, error } = await supabase
    .from('units')
    .update(values)
    .eq('id', params.id)
    .eq('org_id', orgId)
    .select()
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Unit not found', 404)
  return apiOk(data)
}
