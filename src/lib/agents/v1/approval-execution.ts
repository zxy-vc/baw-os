// BaW OS — Ejecución de una aprobación: una sola vez por approval_id (#182).
//
// Antes, cada ruta de grant (app, API v1 y botón de Discord) leía la aprobación
// pendiente, ejecutaba el dispatcher y DESPUÉS guardaba la resolución. Dos
// resoluciones simultáneas leían 'pending' y ejecutaban las dos.
//
// Ahora las tres usan executeApprovalGrant():
//   1. RECLAMA la aprobación con un UPDATE condicional
//      (status 'pending' → 'granted', result = marcador «en curso»). Postgres
//      bloquea la fila: solo un UPDATE concurrente la encuentra en 'pending';
//      los demás no actualizan nada y responden «ya resuelta».
//   2. Solo quien la reclamó ejecuta el dispatcher.
//   3. Éxito: guarda el resultado. Falla limpia del dispatcher (ok:false, que
//      no produjo efecto): la devuelve a 'pending' para reintentar, igual que
//      antes. Excepción inesperada: NO la devuelve (no se sabe si hubo efecto):
//      queda 'granted' con result.execution = 'unknown' para revisión humana.
//   4. Auditoría (agent_runs + agent_actions) una sola vez, del que la reclamó.
//
// Semántica «a lo más una vez»: si guardar el resultado falla después del
// efecto, la aprobación ya no está en 'pending' y ningún reintento la vuelve a
// ejecutar; queda con el marcador «en curso» (visible en result) para revisión.
// No requiere migración: usa los estados existentes de agent_approvals.

import { createServiceClient } from '@/lib/supabase'
import { dispatchApprovedAction, type DispatchResult } from './dispatcher'

export interface ApprovalRow {
  id: string
  org_id: string
  agent_id: string
  action_type: string
  payload: Record<string, unknown> | null
  status: string
  expires_at: string
}

export type ApprovalGrantOutcome =
  | { kind: 'not_found' }
  | { kind: 'not_pending'; status: string }
  | { kind: 'expired' }
  | { kind: 'dispatch_failed'; approval: ApprovalRow; error: string }
  | { kind: 'dispatch_unknown'; approval: ApprovalRow; error: string }
  | { kind: 'granted'; approval: ApprovalRow; dispatch: DispatchResult }

export interface ApprovalGrantInput {
  approvalId: string
  /** Org del que resuelve; null solo para Discord (la org sale de la aprobación). */
  orgId: string | null
  resolvedBy?: string | null
  resolvedByDiscordUser?: string | null
  resolutionNote?: string | null
  audit: {
    triggeredBy: 'manual' | 'agent'
    triggeredByUser?: string | null
    resolvedVia: 'app' | 'api' | 'discord'
  }
}

/** Resuelve (deniega) una aprobación solo si sigue en 'pending'. */
export async function denyPendingApproval(input: {
  approvalId: string
  orgId: string | null
  resolvedBy?: string | null
  resolvedByDiscordUser?: string | null
  resolutionNote?: string | null
}): Promise<boolean> {
  const db = createServiceClient()
  let q = db
    .from('agent_approvals')
    .update({
      status: 'denied',
      resolved_at: new Date().toISOString(),
      ...(input.resolvedBy !== undefined ? { resolved_by: input.resolvedBy } : {}),
      ...(input.resolvedByDiscordUser !== undefined
        ? { resolved_by_discord_user: input.resolvedByDiscordUser }
        : {}),
      ...(input.resolutionNote !== undefined ? { resolution_note: input.resolutionNote } : {}),
    })
    .eq('id', input.approvalId)
    .eq('status', 'pending')
  if (input.orgId) q = q.eq('org_id', input.orgId)
  const { data } = await q.select('id').maybeSingle()
  return !!data
}

export async function executeApprovalGrant(input: ApprovalGrantInput): Promise<ApprovalGrantOutcome> {
  const db = createServiceClient()

  let read = db
    .from('agent_approvals')
    .select('id, org_id, agent_id, action_type, payload, status, expires_at')
    .eq('id', input.approvalId)
  if (input.orgId) read = read.eq('org_id', input.orgId)
  const { data: found, error: readErr } = await read.maybeSingle()
  if (readErr) throw readErr
  if (!found) return { kind: 'not_found' }
  const approval = found as ApprovalRow
  if (approval.status !== 'pending') return { kind: 'not_pending', status: approval.status }

  const nowIso = new Date().toISOString()
  if (new Date(approval.expires_at).getTime() < Date.now()) {
    await db
      .from('agent_approvals')
      .update({ status: 'expired', resolved_at: nowIso })
      .eq('id', approval.id)
      .eq('status', 'pending')
    return { kind: 'expired' }
  }

  // 1. Reclamo atómico: solo un UPDATE concurrente encuentra la fila en 'pending'.
  const claim = crypto.randomUUID()
  const { data: claimed, error: claimErr } = await db
    .from('agent_approvals')
    .update({
      status: 'granted',
      resolved_at: nowIso,
      ...(input.resolvedBy !== undefined ? { resolved_by: input.resolvedBy } : {}),
      ...(input.resolvedByDiscordUser !== undefined
        ? { resolved_by_discord_user: input.resolvedByDiscordUser }
        : {}),
      ...(input.resolutionNote !== undefined ? { resolution_note: input.resolutionNote } : {}),
      result: { execution: 'in_progress', claim, claimed_at: nowIso } as object,
    })
    .eq('id', approval.id)
    .eq('org_id', approval.org_id)
    .eq('status', 'pending')
    .gt('expires_at', nowIso)
    .select('id')
    .maybeSingle()
  if (claimErr) throw claimErr
  if (!claimed) {
    // Otra resolución la tomó entre la lectura y el reclamo.
    const { data: now } = await db
      .from('agent_approvals')
      .select('status')
      .eq('id', approval.id)
      .maybeSingle()
    return { kind: 'not_pending', status: ((now as { status?: string } | null)?.status as string) ?? 'unknown' }
  }

  // 2. Solo el que reclamó ejecuta.
  let dispatch: DispatchResult
  try {
    dispatch = await dispatchApprovedAction({
      approvalId: approval.id,
      orgId: approval.org_id,
      agentId: approval.agent_id,
      actionType: approval.action_type,
      payload: approval.payload || {},
      resolvedBy: input.resolvedBy ?? null,
    })
  } catch (e) {
    const error = e instanceof Error ? e.message : 'dispatch threw'
    await db
      .from('agent_approvals')
      .update({ result: { execution: 'unknown', claim, error } as object })
      .eq('id', approval.id)
      .eq('status', 'granted')
    await audit(db, input, approval, { ok: false, error })
    return { kind: 'dispatch_unknown', approval, error }
  }

  // 3. Guardar resultado o devolver a 'pending' si el dispatcher falló limpio.
  if (dispatch.ok) {
    await db
      .from('agent_approvals')
      .update({ result: (dispatch.result || {}) as object })
      .eq('id', approval.id)
      .eq('status', 'granted')
  } else {
    await db
      .from('agent_approvals')
      .update({
        status: 'pending',
        resolved_at: null,
        ...(input.resolvedBy !== undefined ? { resolved_by: null } : {}),
        ...(input.resolvedByDiscordUser !== undefined ? { resolved_by_discord_user: null } : {}),
        result: { error: dispatch.error } as object,
      })
      .eq('id', approval.id)
      .eq('status', 'granted')
  }

  // 4. Auditoría, una vez.
  await audit(db, input, approval, dispatch)

  if (!dispatch.ok) {
    return { kind: 'dispatch_failed', approval, error: dispatch.error || 'execution failed' }
  }
  return { kind: 'granted', approval, dispatch }
}

async function audit(
  db: ReturnType<typeof createServiceClient>,
  input: ApprovalGrantInput,
  approval: ApprovalRow,
  dispatch: DispatchResult
): Promise<void> {
  const nowIso = new Date().toISOString()
  const { data: run } = await db
    .from('agent_runs')
    .insert({
      org_id: approval.org_id,
      agent_id: approval.agent_id,
      triggered_by: input.audit.triggeredBy,
      ...(input.audit.triggeredByUser ? { triggered_by_user: input.audit.triggeredByUser } : {}),
      status: dispatch.ok ? 'succeeded' : 'failed',
      input: {
        approval_id: approval.id,
        action_type: approval.action_type,
        resolved_via: input.audit.resolvedVia,
      } as object,
      output: dispatch.ok ? ((dispatch.result || {}) as object) : ({ error: dispatch.error } as object),
      finished_at: nowIso,
      error: dispatch.ok ? null : dispatch.error,
    })
    .select('id')
    .single()

  if (run) {
    await db.from('agent_actions').insert({
      run_id: (run as { id: string }).id,
      org_id: approval.org_id,
      agent_id: approval.agent_id,
      action_type: approval.action_type,
      entity_type: dispatch.entityType ?? null,
      entity_id: dispatch.entityId ?? null,
      status: dispatch.ok ? 'ok' : 'failed',
      payload: (approval.payload || {}) as object,
      result: (dispatch.result || {}) as object,
      error: dispatch.error ?? null,
    })
  }
}
