// BaW OS — Admin: grant approval (humanos via supabase auth)
// POST /api/admin/approvals/:id/grant
// Reusa el dispatcher de v1 vía executeApprovalGrant: una sola ejecución por aprobación (#182).
import { NextRequest, NextResponse } from 'next/server'
import { requireAdminCaller } from '@/lib/admin-auth'
import { createServiceClient } from '@/lib/supabase'
import { resolvePatchApproval } from '@/lib/agents/v1/dispatcher'
import { patchApprovalColumns } from '@/lib/agents/v1/resource-approval'
import { executeApprovalGrant } from '@/lib/agents/v1/approval-execution'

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
  const { data: approval, error } = await supabase
    .from('agent_approvals')
    .select(patchApprovalColumns)
    .eq('id', id)
    .eq('org_id', auth.orgId)
    .maybeSingle()

  if (error) {
    return NextResponse.json(
      { success: false, error: { code: 'query_error', message: error.message } },
      { status: 500 }
    )
  }
  if (!approval) {
    return NextResponse.json(
      { success: false, error: { code: 'not_found', message: 'approval not found' } },
      { status: 404 }
    )
  }
  const patch = resolvePatchApproval(supabase, approval, {
    decision: 'grant', userId: auth.userId, note: body.resolution_note,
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
      data: { approval_id: id, status: 'granted', action_type: approval.action_type, result: resolved.result },
    })
  }

  // Una sola ejecución por aprobación (#182): reclamo atómico → dispatcher → auditoría.
  let outcome
  try {
    outcome = await executeApprovalGrant({
      approvalId: id,
      orgId: auth.orgId,
      resolvedBy: auth.userId,
      resolutionNote: body.resolution_note ?? null,
      audit: { triggeredBy: 'manual', triggeredByUser: auth.userId, resolvedVia: 'app' },
    })
  } catch (e) {
    return NextResponse.json(
      { success: false, error: { code: 'query_error', message: e instanceof Error ? e.message : 'error' } },
      { status: 500 }
    )
  }

  switch (outcome.kind) {
    case 'not_found':
      return NextResponse.json(
        { success: false, error: { code: 'not_found', message: 'approval not found' } },
        { status: 404 }
      )
    case 'not_pending':
      return NextResponse.json(
        {
          success: false,
          error: { code: 'invalid_state', message: `approval is '${outcome.status}', cannot grant` },
        },
        { status: 409 }
      )
    case 'expired':
      return NextResponse.json(
        { success: false, error: { code: 'expired', message: 'approval expired' } },
        { status: 410 }
      )
    case 'persist_error':
      return NextResponse.json(
        {
          success: false,
          error: { code: 'persist_error', message: `could not claim the approval; nothing ran, retry: ${outcome.error}` },
        },
        { status: 503 }
      )
    case 'dispatch_failed':
    case 'dispatch_unknown':
      return NextResponse.json(
        { success: false, error: { code: outcome.kind, message: outcome.error } },
        { status: 500 }
      )
    case 'granted':
      return NextResponse.json({
        success: true,
        data: {
          approval_id: id,
          status: 'granted',
          action_type: outcome.approval.action_type,
          result: outcome.dispatch.result,
          audited: outcome.audited,
        },
      })
  }
}
