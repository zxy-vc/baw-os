// BaW OS — Audit Log API
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request:
// la entrada se escribe en ESA org (antes: `getOrgId()`, la org cacheada en el
// proceso, así que la bitácora de una org podía recibir entradas de otra).
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId, body } = caller

  const supabase = createServiceClient()

  const { actor_type, actor_id, action } = body
  if (!actor_type || !actor_id || !action) {
    return apiError('actor_type, actor_id, and action are required')
  }
  if (!['human', 'agent'].includes(actor_type as string)) {
    return apiError('actor_type must be human or agent')
  }

  const { data, error } = await supabase
    .from('audit_log')
    .insert({
      org_id: orgId,
      actor_type,
      actor_id,
      action,
      entity_type: body.entity_type || null,
      entity_id: body.entity_id || null,
      before_data: body.before_data || null,
      after_data: body.after_data || null,
      metadata: body.metadata || null,
    })
    .select()
    .single()

  if (error) return apiError(error.message, 500)
  return apiOk(data)
}
