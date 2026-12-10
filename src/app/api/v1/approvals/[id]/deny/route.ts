// BaW OS v1 — POST /v1/approvals/:id/deny
// Exige 'approvals:resolve', que ninguna credencial de agente puede tener desde
// #175: ningún agente resuelve aprobaciones. Humanos: /api/admin/approvals.
import { NextRequest, NextResponse } from 'next/server'
import { v1Ok, v1Error } from '@/lib/agents/v1/responses'
import { createServiceClient } from '@/lib/supabase'
import { resolvePatchApproval } from '@/lib/agents/v1/dispatcher'
import { patchApprovalColumns } from '@/lib/agents/v1/resource-approval'
import { authenticateAgentRequest, agentAuthErrorResponse } from '@/lib/agents/auth'
import { denyPendingApproval } from '@/lib/agents/v1/approval-execution'

function extractId(req: NextRequest): string | null {
  const m = req.nextUrl.pathname.match(/\/v1\/approvals\/([^/]+)\/deny/)
  return m?.[1] ?? null
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateAgentRequest(req, ['approvals:resolve'])
  if (!auth.ok) return agentAuthErrorResponse(auth)

  const id = extractId(req)
  if (!id) return v1Error('invalid_path', 'approval id missing', 400)

  let bodyJson: { resolution_note?: string } = {}
  try {
    const text = await req.text()
    if (text) bodyJson = JSON.parse(text)
  } catch {
    return v1Error('invalid_json', 'body must be valid JSON', 400)
  }

  const supabase = createServiceClient()
  const { data: approval, error } = await supabase
    .from('agent_approvals')
    .select(patchApprovalColumns)
    .eq('id', id)
    .eq('org_id', auth.orgId)
    .maybeSingle()

  if (error) return v1Error('query_error', error.message, 500)
  if (!approval) return v1Error('not_found', `approval ${id} not found`, 404)
  const patch = resolvePatchApproval(supabase, approval, {
    decision: 'deny', note: bodyJson.resolution_note,
  })
  if (patch) {
    const resolved = await patch
    if (!resolved.ok) return v1Error('resolution_failed', resolved.error ?? 'No se pudo resolver', resolved.errorStatus ?? 500)
    return v1Ok({ approval_id: id, status: 'denied', action_type: approval.action_type })
  }

  if (approval.status !== 'pending') {
    return v1Error('invalid_state', `approval is '${approval.status}', cannot deny`, 409)
  }

  // Solo si sigue pendiente (#182): no pisa un grant concurrente que ya la reclamó.
  const denied = await denyPendingApproval({
    approvalId: id,
    orgId: auth.orgId,
    resolutionNote: bodyJson.resolution_note ?? null,
  })
  if (denied === 'not_found') return v1Error('not_found', `approval ${id} not found`, 404)
  if (denied === 'not_pending') return v1Error('invalid_state', 'approval is no longer pending, cannot deny', 409)
  if (denied === 'expired') return v1Error('expired', 'approval expired', 410)
  if (denied === 'error') return v1Error('query_error', 'could not deny the approval; it may still be pending', 500)

  return v1Ok({
    approval_id: id,
    status: 'denied',
    action_type: approval.action_type,
  })
}
