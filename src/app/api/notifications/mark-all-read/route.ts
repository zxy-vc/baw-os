// BaW OS — Mark All Notifications as Read
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request:
// marca como leídos SOLO los eventos de esa org.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()

  const { error } = await supabase
    .from('webhook_events')
    .update({ read: true })
    .eq('org_id', orgId)
    .eq('read', false)

  if (error) return apiError(error.message, 500)
  return apiOk({ message: 'All notifications marked as read' })
}
