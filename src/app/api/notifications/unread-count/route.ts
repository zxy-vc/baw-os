// BaW OS — Unread Notifications Count
//
// BAW-2 (#72): la llaman la UI (AppShell y Sidebar, cada 30 s, con sesión y sin
// API key) y las integraciones. Con sesión cuenta los eventos de la org activa
// del usuario; con API key exige org explícita. Antes exigía la API key (la UI
// recibía 401 siempre) y contaba los de la org cacheada en el proceso.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { resolveOrgForRead } from '@/lib/integration-auth'

export async function GET(request: NextRequest) {
  const caller = await resolveOrgForRead(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()

  const { count, error } = await supabase
    .from('webhook_events')
    .select('*', { count: 'exact', head: true })
    .eq('org_id', orgId)
    .eq('read', false)

  if (error) return apiError(error.message, 500)
  return apiOk({ count: count || 0 })
}
