// BaW OS — Units API (Tier 2 Agent Interface)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request
// (antes: `getOrgId()`, la org cacheada en el proceso). El POST usa lista blanca
// de campos y valida que `building_id` sea de la org.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller, pickAllowedFields } from '@/lib/integration-auth'
import { findForeignRef } from '@/lib/agents/v1/org-refs'
import { UNIT_FIELDS } from '@/lib/legacy-fields'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)
  const status = searchParams.get('status')
  const type = searchParams.get('type')

  let query = supabase.from('units').select('*').eq('org_id', orgId)
  if (status) query = query.eq('status', status)
  if (type) query = query.eq('type', type)

  const { data, error } = await query.order('number')
  if (error) return apiError(error.message, 500)
  return apiOk(data)
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const picked = pickAllowedFields(caller.body, UNIT_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values

  const supabase = createServiceClient()
  const foreign = await findForeignRef(supabase, orgId, [
    { table: 'buildings', id: values.building_id as string | undefined, field: 'building_id' },
  ])
  if (foreign) return apiError(`${foreign} not found in this organization`, 404)

  const { data, error } = await supabase
    .from('units')
    .insert({ ...values, org_id: orgId })
    .select()
    .single()

  if (error) return apiError(error.message, 500)
  return apiOk(data)
}
