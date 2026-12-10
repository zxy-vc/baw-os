// BaW OS — Admin: deny approval (humano)
// POST /api/admin/approvals/:id/deny
import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { resolvePatchApproval } from '@/lib/agents/v1/dispatcher'
import { patchApprovalColumns } from '@/lib/agents/v1/resource-approval'
import { requireAdminCaller } from '@/lib/admin-auth'
import { denyPendingApproval } from '@/lib/agents/v1/approval-execution'

interface RouteContext {
  params: Promise<{ id: string }>
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const auth = await requireAdminCaller()
  if (!auth.ok) {
    return NextResponse.json(
      { success: false, error: { code: 'unauthorized', message: auth.message } },
      { status: auth.status }
    )
  }

  const { id } = await ctx.params
  if (!id) {
    return NextResponse.json(
      { success: false, error: { code: 'invalid_path', message: 'approval id missing' } },
      { status: 400 }
    )
  }

  let body: { resolution_note?: string } = {}
  try {
    const text = await req.text()
    if (text) body = JSON.parse(text)
  } catch {
    return NextResponse.json(
      { success: false, error: { code: 'invalid_json', message: 'body must be JSON' } },
      { status: 400 }
    )
  }

  const supabase = createServiceClient()
  const { data: approval } = await supabase
    .from('agent_approvals')
    .select(patchApprovalColumns)
    .eq('id', id)
    .eq('org_id', auth.orgId)
    .maybeSingle()

  if (!approval) {
    return NextResponse.json(
      { success: false, error: { code: 'not_found', message: 'approval not found' } },
      { status: 404 }
    )
  }
  const patch = resolvePatchApproval(supabase, approval, {
    decision: 'deny', userId: auth.userId, note: body.resolution_note,
  })
  if (patch) {
    const resolved = await patch
    if (!resolved.ok) {
      return NextResponse.json({
        success: false, error: { code: 'resolution_failed', message: resolved.error },
      }, { status: resolved.errorStatus ?? 500 })
    }
    return NextResponse.json({
      success: true,
      data: { approval_id: id, status: 'denied', action_type: approval.action_type },
    })
  }

  if (approval.status !== 'pending') {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: 'invalid_state',
          message: `approval is '${approval.status}', cannot deny`,
        },
      },
      { status: 409 }
    )
  }

  // Solo si sigue pendiente (#182): no pisa un grant concurrente que ya la reclamó.
  const denied = await denyPendingApproval({
    approvalId: id,
    orgId: auth.orgId,
    resolvedBy: auth.userId,
    resolutionNote: body.resolution_note ?? null,
  })
  if (denied !== 'denied') {
    const map = {
      not_found: [404, 'not_found', 'approval not found'],
      not_pending: [409, 'invalid_state', 'approval is no longer pending, cannot deny'],
      expired: [410, 'expired', 'approval expired'],
      error: [500, 'query_error', 'could not deny the approval; it may still be pending'],
    } as const
    const [status, code, message] = map[denied]
    return NextResponse.json({ success: false, error: { code, message } }, { status })
  }

  return NextResponse.json({
    success: true,
    data: {
      approval_id: id,
      status: 'denied',
      action_type: approval.action_type,
    },
  })
}
