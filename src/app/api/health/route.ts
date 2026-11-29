// BaW OS — Health Check API (Tier 2 Agent Interface)
//
// BAW-2 (#72): solo integración. Exige API key + org explícita validada y
// reporta los conteos de ESA org (antes: la org cacheada en el proceso).
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()

  const [unitsRes, contractsRes] = await Promise.all([
    supabase.from('units').select('id', { count: 'exact', head: true }).eq('org_id', orgId),
    supabase.from('contracts').select('id', { count: 'exact', head: true }).eq('org_id', orgId).eq('status', 'active'),
  ])

  if (unitsRes.error || contractsRes.error) {
    return apiError('Database connection failed', 500)
  }

  return apiOk({
    status: 'ok',
    org: orgId,
    units: unitsRes.count ?? 0,
    contracts: contractsRes.count ?? 0,
  })
}
