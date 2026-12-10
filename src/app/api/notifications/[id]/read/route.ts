// BaW OS — Mark Notification as Read
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request.
// Un evento de otra org responde 404.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()

  const { data, error } = await supabase
    .from('webhook_events')
    .update({ read: true })
    .eq('id', params.id)
    .eq('org_id', orgId)
    .select()
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Notification not found', 404)
  return apiOk(data)
}
