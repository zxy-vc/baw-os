import { createHash } from 'node:crypto'
import type { createServiceClient } from '@/lib/supabase'

export interface PatchReceipt {
  actionType: string
  entityType: string
  entityId: string
  fields: string[]
}

export function resourceAuditId(orgId: string, agentId: string, seed: string): string {
  const hex = createHash('sha256').update(JSON.stringify([orgId, agentId, seed])).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export async function auditResourcePatch(
  db: ReturnType<typeof createServiceClient>,
  scope: { orgId: string; agentId: string },
  seed: string,
  receipt: PatchReceipt,
  approval?: { id: string; resolvedBy: string | null },
) {
  const runId = resourceAuditId(scope.orgId, scope.agentId, 'run:' + seed)
  const actionId = resourceAuditId(scope.orgId, scope.agentId, 'action:' + seed)
  const identity = { org_id: scope.orgId, agent_id: scope.agentId }
  const run = {
    id: runId,
    ...identity,
    triggered_by: approval ? 'manual' : 'agent',
    triggered_by_user: approval?.resolvedBy ?? null,
    status: 'succeeded',
    finished_at: new Date().toISOString(),
    input: { action_type: receipt.actionType, approval_id: approval?.id },
    output: { id: receipt.entityId },
  }
  const { data: insertedRun, error: runError } = await db.from('agent_runs')
    .upsert(run, { onConflict: 'id', ignoreDuplicates: true }).select('id').maybeSingle()
  if (runError) throw runError
  if (!insertedRun) {
    const { data: existing, error } = await db.from('agent_runs')
      .select('triggered_by, triggered_by_user, status, input, output')
      .match({ ...identity, id: runId }).maybeSingle()
    if (
      error || !existing || existing.triggered_by !== run.triggered_by ||
      existing.triggered_by_user !== run.triggered_by_user || existing.status !== run.status ||
      existing.input?.action_type !== run.input.action_type || existing.input?.approval_id !== run.input.approval_id ||
      existing.output?.id !== run.output.id
    ) throw new Error('El run existente no coincide con el acuse del PATCH')
  }

  const action = {
    id: actionId,
    run_id: runId,
    ...identity,
    action_type: receipt.actionType,
    entity_type: receipt.entityType,
    entity_id: receipt.entityId,
    status: 'ok',
    payload: { fields: receipt.fields },
    result: { id: receipt.entityId },
  }
  const { data: insertedAction, error: actionError } = await db.from('agent_actions')
    .upsert(action, { onConflict: 'id', ignoreDuplicates: true }).select('id').maybeSingle()
  if (actionError) throw actionError
  if (!insertedAction) {
    const { data: existing, error } = await db.from('agent_actions').select('payload, result')
      .match({
        ...identity, id: actionId, run_id: runId, action_type: action.action_type,
        entity_type: action.entity_type, entity_id: action.entity_id, status: action.status,
      }).maybeSingle()
    if (
      error || !existing || JSON.stringify(existing.payload?.fields) !== JSON.stringify(receipt.fields) ||
      existing.result?.id !== receipt.entityId
    ) throw new Error('La acción existente no coincide con el acuse del PATCH')
  }
}
