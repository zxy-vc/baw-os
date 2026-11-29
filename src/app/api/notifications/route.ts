// BaW OS — Notifications API
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request
// (antes: `getOrgId()`, la org cacheada en el proceso). La bandeja de la UI lee
// `webhook_events` con el cliente de Supabase del navegador, no esta ruta.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)
  const page = parseInt(searchParams.get('page') || '1', 10)
  const limit = parseInt(searchParams.get('limit') || '20', 10)
  const offset = (page - 1) * limit

  const { data, error, count } = await supabase
    .from('webhook_events')
    .select('*', { count: 'exact' })
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)

  if (error) return apiError(error.message, 500)
  return apiOk({ events: data, total: count, page, limit })
}
