// BaW OS v1 — POST /v1/approvals/:id/grant
// Otorga aprobación humana a una acción pendiente y la ejecuta vía dispatcher.
// Importante: exige 'approvals:resolve', y desde #175 ninguna credencial de
// agente puede tenerlo (authenticateAgentRequest rechaza la credencial entera
// y la migración 20261129010000 lo prohíbe en la BD). O sea: ningún agente
// resuelve aprobaciones por aquí. Los humanos usan /api/admin/approvals/:id/*
// con su sesión, o el botón de Discord.
import { NextRequest, NextResponse } from 'next/server'
import { v1Ok, v1Error } from '@/lib/agents/v1/responses'
import { authenticateAgentRequest, agentAuthErrorResponse } from '@/lib/agents/auth'
import { createServiceClient } from '@/lib/supabase'
import { resolvePatchApproval } from '@/lib/agents/v1/dispatcher'
import { patchApprovalColumns } from '@/lib/agents/v1/resource-approval'
import { executeApprovalGrant } from '@/lib/agents/v1/approval-execution'

function extractId(req: NextRequest): string | null {
  const m = req.nextUrl.pathname.match(/\/v1\/approvals\/([^/]+)\/grant/)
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
    decision: 'grant', note: bodyJson.resolution_note,
  })
  if (patch) {
    const resolved = await patch
    if (!resolved.ok) return v1Error('resolution_failed', resolved.error ?? 'No se pudo resolver', resolved.errorStatus ?? 500)
    return v1Ok({ approval_id: id, status: 'granted', action_type: approval.action_type, result: resolved.result })
  }

  // Una sola ejecución por aprobación (#182): reclamo atómico → dispatcher → auditoría.
  let outcome
  try {
    outcome = await executeApprovalGrant({
      approvalId: id,
      orgId: auth.orgId,
      resolutionNote: bodyJson.resolution_note ?? null,
      audit: { triggeredBy: 'agent', resolvedVia: 'api' },
    })
  } catch (e) {
    return v1Error('query_error', e instanceof Error ? e.message : 'error', 500)
  }

  switch (outcome.kind) {
    case 'not_found':
      return v1Error('not_found', `approval ${id} not found`, 404)
    case 'not_pending':
      return v1Error('invalid_state', `approval is '${outcome.status}', cannot grant`, 409)
    case 'expired':
      return v1Error('expired', 'approval expired before grant', 410)
    case 'persist_error':
      return v1Error('persist_error', `could not claim the approval; nothing ran, retry: ${outcome.error}`, 503)
    case 'dispatch_failed':
    case 'dispatch_unknown':
      return v1Error(outcome.kind, outcome.error, 500)
    case 'granted':
      return v1Ok({
        approval_id: id,
        status: 'granted',
        action_type: outcome.approval.action_type,
        result: outcome.dispatch.result,
        audited: outcome.audited,
      })
  }
}
