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
//   3. Éxito: guarda el resultado. Falla CONFIRMADA sin efecto (noEffect del
//      dispatcher: validación previa o SQLSTATE de rechazo): la devuelve a
//      'pending' para reintentar. Resultado INCIERTO (excepción, o error sin
//      SQLSTATE: p.ej. se perdió la respuesta de un INSERT que pudo
//      confirmarse): NO la devuelve; queda 'granted' con
//      result.execution = 'unknown' para revisión humana.
//   Si el UPDATE del reclamo se confirma pero se pierde su respuesta, releer la
//   fila y encontrar NUESTRO claim basta para seguir (no queda huérfana).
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
  /** No se pudo reclamar por un error de BD y sigue 'pending': reintentable, nada se ejecutó. */
  | { kind: 'persist_error'; error: string }
  /** Falla confirmada sin efecto. requeued=false: no se pudo devolver a 'pending' (queda bloqueada). */
  | { kind: 'dispatch_failed'; approval: ApprovalRow; error: string; requeued: boolean }
  /** Resultado incierto: queda 'granted' con result.execution='unknown' para revisión humana. */
  | { kind: 'dispatch_unknown'; approval: ApprovalRow; error: string }
  | { kind: 'granted'; approval: ApprovalRow; dispatch: DispatchResult; resultSaved: boolean; audited: boolean }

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

type DB = ReturnType<typeof createServiceClient>

/** Reintentos del reclamo condicional mientras la fila siga 'pending'. */
const CLAIM_ATTEMPTS = 3

async function readApproval(db: DB, approvalId: string, orgId: string | null) {
  let read = db
    .from('agent_approvals')
    .select('id, org_id, agent_id, action_type, payload, status, expires_at')
    .eq('id', approvalId)
  if (orgId) read = read.eq('org_id', orgId)
  const { data, error } = await read.maybeSingle()
  if (error) throw error
  return (data as ApprovalRow | null) ?? null
}

export type DenyOutcome = 'denied' | 'not_found' | 'not_pending' | 'expired' | 'error'

/**
 * Deniega una aprobación solo si sigue 'pending' y vigente (#182). Distingue
 * no encontrada, ya resuelta, vencida y error de BD (que NO es «ya resuelta»).
 */
export async function denyPendingApproval(input: {
  approvalId: string
  orgId: string | null
  resolvedBy?: string | null
  resolvedByDiscordUser?: string | null
  resolutionNote?: string | null
}): Promise<DenyOutcome> {
  const db = createServiceClient()
  let approval: ApprovalRow | null
  try {
    approval = await readApproval(db, input.approvalId, input.orgId)
  } catch {
    return 'error'
  }
  if (!approval) return 'not_found'
  if (approval.status !== 'pending') return 'not_pending'
  const nowIso = new Date().toISOString()
  if (new Date(approval.expires_at).getTime() < Date.now()) {
    await db
      .from('agent_approvals')
      .update({ status: 'expired', resolved_at: nowIso })
      .eq('id', approval.id)
      .eq('org_id', approval.org_id)
      .eq('status', 'pending')
    return 'expired'
  }
  const { data } = await db
    .from('agent_approvals')
    .update({
      status: 'denied',
      resolved_at: nowIso,
      ...(input.resolvedBy !== undefined ? { resolved_by: input.resolvedBy } : {}),
      ...(input.resolvedByDiscordUser !== undefined
        ? { resolved_by_discord_user: input.resolvedByDiscordUser }
        : {}),
      ...(input.resolutionNote !== undefined ? { resolution_note: input.resolutionNote } : {}),
    })
    .eq('id', approval.id)
    .eq('org_id', approval.org_id)
    .eq('status', 'pending')
    .gt('expires_at', nowIso)
    .select('id')
    .maybeSingle()
  if (data) return 'denied'
  // Sin fila: ¿la ganó otra resolución, o falló la escritura? Releer decide.
  try {
    const now = await readApproval(db, approval.id, approval.org_id)
    // Denegada (por esta llamada con respuesta perdida, o por otra): el resultado es el mismo.
    if (now && now.status === 'denied') return 'denied'
    if (now && now.status !== 'pending') return 'not_pending'
  } catch {
    return 'error'
  }
  return 'error'
}

export async function executeApprovalGrant(input: ApprovalGrantInput): Promise<ApprovalGrantOutcome> {
  const db = createServiceClient()

  const approval = await readApproval(db, input.approvalId, input.orgId)
  if (!approval) return { kind: 'not_found' }
  if (approval.status !== 'pending') return { kind: 'not_pending', status: approval.status }

  const nowIso = new Date().toISOString()
  if (new Date(approval.expires_at).getTime() < Date.now()) {
    await db
      .from('agent_approvals')
      .update({ status: 'expired', resolved_at: nowIso })
      .eq('id', approval.id)
      .eq('org_id', approval.org_id)
      .eq('status', 'pending')
    return { kind: 'expired' }
  }

  // 1. Reclamo atómico: solo un UPDATE concurrente encuentra la fila en 'pending'.
  //    Si el UPDATE falla o no toca filas, releer decide: con NUESTRO claim
  //    (se confirmó y se perdió la respuesta, o se confirmó tarde) seguimos; si
  //    sigue 'pending' (no se aplicó, u otro grant la reencoló) se reintenta el
  //    MISMO reclamo, acotado; con otro estado, ya la resolvió alguien más.
  const claim = crypto.randomUUID()
  const claimPatch = {
    status: 'granted',
    resolved_at: nowIso,
    ...(input.resolvedBy !== undefined ? { resolved_by: input.resolvedBy } : {}),
    ...(input.resolvedByDiscordUser !== undefined ? { resolved_by_discord_user: input.resolvedByDiscordUser } : {}),
    ...(input.resolutionNote !== undefined ? { resolution_note: input.resolutionNote } : {}),
    result: { execution: 'in_progress', claim, claimed_at: nowIso } as object,
  }
  let owned = false
  let lastErr: { message?: string } | null = null
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS && !owned; attempt++) {
    const { data: claimed, error: claimErr } = await db
      .from('agent_approvals')
      .update(claimPatch)
      .eq('id', approval.id)
      .eq('org_id', approval.org_id)
      .eq('status', 'pending')
      .gt('expires_at', new Date().toISOString())
      .select('id')
      .maybeSingle()
    if (claimed && !claimErr) {
      owned = true
      break
    }
    if (claimErr) lastErr = claimErr as { message?: string }
    const { data: now, error: rereadErr } = await db
      .from('agent_approvals')
      .select('status, result, expires_at')
      .eq('id', approval.id)
      .eq('org_id', approval.org_id)
      .maybeSingle()
    if (rereadErr) throw rereadErr
    const row = now as { status?: string; result?: { claim?: string } | null; expires_at?: string } | null
    if (row?.status === 'granted' && row.result?.claim === claim) {
      owned = true
      break
    }
    if (row?.status !== 'pending') return { kind: 'not_pending', status: row?.status ?? 'unknown' }
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return { kind: 'expired' }
  }
  if (!owned) {
    // Sigue 'pending' tras los reintentos: nada se ejecutó; reintentable.
    return { kind: 'persist_error', error: lastErr?.message || 'could not claim the approval' }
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
    dispatch = { ok: false, error: e instanceof Error ? e.message : 'dispatch threw' }
  }

  // 3a. Incierto (excepción, o ok:false sin noEffect): no se reintenta solo.
  if (!dispatch.ok && !dispatch.noEffect) {
    const error = dispatch.error || 'execution failed'
    const { error: markErr } = await db
      .from('agent_approvals')
      .update({ result: { execution: 'unknown', claim, error } as object })
      .eq('id', approval.id)
      .eq('org_id', approval.org_id)
      .eq('status', 'granted')
    if (markErr) console.error('approval unknown-mark failed:', approval.id, markErr)
    await audit(db, input, approval, { ok: false, error })
    return { kind: 'dispatch_unknown', approval, error }
  }

  // 3b. Falla confirmada sin efecto: vuelve a 'pending' (solo si sigue siendo nuestra).
  if (!dispatch.ok) {
    const { data: requeued, error: requeueErr } = await db
      .from('agent_approvals')
      .update({
        status: 'pending',
        resolved_at: null,
        ...(input.resolvedBy !== undefined ? { resolved_by: null } : {}),
        ...(input.resolvedByDiscordUser !== undefined ? { resolved_by_discord_user: null } : {}),
        result: { error: dispatch.error } as object,
      })
      .eq('id', approval.id)
      .eq('org_id', approval.org_id)
      .eq('status', 'granted')
      .select('id')
      .maybeSingle()
    let isRequeued = !requeueErr && !!requeued
    if (!isRequeued) {
      // El UPDATE pudo confirmarse y perderse la respuesta: releer decide.
      if (requeueErr) console.error('approval requeue failed:', approval.id, requeueErr)
      const { data: after } = await db.from('agent_approvals').select('status').eq('id', approval.id).eq('org_id', approval.org_id).maybeSingle()
      isRequeued = (after as { status?: string } | null)?.status === 'pending'
    }
    await audit(db, input, approval, dispatch)
    return { kind: 'dispatch_failed', approval, error: dispatch.error || 'execution failed', requeued: isRequeued }
  }

  // 3c. Éxito: guardar resultado. Si falla, el efecto ya ocurrió y la fila no
  //     está en 'pending': nadie la re-ejecuta; queda el marcador «en curso».
  const { error: saveErr } = await db
    .from('agent_approvals')
    .update({ result: (dispatch.result || {}) as object })
    .eq('id', approval.id)
    .eq('org_id', approval.org_id)
    .eq('status', 'granted')
  if (saveErr) console.error('approval result save failed:', approval.id, saveErr)

  // 4. Auditoría, una vez.
  const audited = await audit(db, input, approval, dispatch)
  return { kind: 'granted', approval, dispatch, resultSaved: !saveErr, audited }
}

async function audit(db: DB, input: ApprovalGrantInput, approval: ApprovalRow, dispatch: DispatchResult): Promise<boolean> {
  const nowIso = new Date().toISOString()
  const { data: run, error: runErr } = await db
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
        ...(input.resolvedByDiscordUser ? { resolved_by_discord_user: input.resolvedByDiscordUser } : {}),
      } as object,
      output: dispatch.ok ? ((dispatch.result || {}) as object) : ({ error: dispatch.error } as object),
      finished_at: nowIso,
      error: dispatch.ok ? null : dispatch.error,
    })
    .select('id')
    .single()
  if (runErr || !run) {
    console.error('approval audit (agent_runs) failed:', approval.id, runErr)
    return false
  }
  const { error: actionErr } = await db.from('agent_actions').insert({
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
  if (actionErr) console.error('approval audit (agent_actions) failed:', approval.id, actionErr)
  return !actionErr
}
