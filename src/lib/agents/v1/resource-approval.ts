import { isDeepStrictEqual } from 'node:util'
import type { DispatchResult } from './dispatcher'
import { resolveActionClassification } from './classifier'
import { ResourceError, type ResourceAction, type ResourceContext } from './resource-write'
import { auditResourcePatch } from './resource-audit'

type DB = ResourceContext['db']

export const patchApprovalColumns =
  'id, org_id, agent_id, credential_id, action_type, payload, status, expires_at, resolved_by, result'

export interface PatchApproval {
  id: string
  org_id: string
  agent_id: string
  credential_id: string | null
  action_type: string
  payload: Record<string, unknown>
  status: string
  expires_at: string
  resolved_by: string | null
  result: { execution?: string; claim?: string; id?: string } | null
}

export interface PatchResolution {
  decision: 'grant' | 'deny'
  userId?: string
  discordUserId?: string
  note?: string
}

const failure = (errorStatus: number, error: string): DispatchResult => ({ ok: false, errorStatus, error })

export async function resolveResourceApproval(
  db: DB,
  approval: PatchApproval,
  resolution: PatchResolution,
  action: ResourceAction,
): Promise<DispatchResult> {
  const { id, org_id, agent_id, credential_id, action_type, status, expires_at } = approval
  const scope = { id, org_id, agent_id, action_type }
  const now = new Date().toISOString()
  const actor = {
    resolved_by: resolution.userId ?? null,
    resolved_by_discord_user: resolution.discordUserId ?? null,
    resolution_note: resolution.note ?? null,
  }
  const target = action_type.split('.')[0]

  async function finish(result: { id: string }, resolvedBy: string | null, claim: string) {
    await auditResourcePatch(db, { orgId: org_id, agentId: agent_id }, id, {
      actionType: action_type, entityType: target, entityId: result.id,
      fields: Object.keys(approval.payload).filter((key) => key !== 'action' && key !== 'id'),
    }, { id, resolvedBy })
    const { error } = await db.from('agent_approvals').update({ result, resource_id: result.id })
      .match(scope).eq('status', 'granted').eq('result->>claim', claim)
    if (error) throw error
    return { ok: true, entityType: target, entityId: result.id, result }
  }

  try {
    if (status === 'granted' && resolution.decision === 'grant' && approval.result?.id) {
      const result = { id: approval.result.id }
      if (approval.result.execution === 'audit_pending' && approval.result.claim) {
        return await finish(result, approval.resolved_by, approval.result.claim)
      }
      return { ok: true, entityType: target, entityId: result.id, result }
    }
    if (status === 'expired') return failure(410, 'La aprobación expiró')
    if (status !== 'pending') return failure(409, 'La aprobación ya se resolvió o sigue en ejecución')
    if (Date.parse(expires_at) <= Date.now()) {
      const { error } = await db.from('agent_approvals').update({ status: 'expired', resolved_at: now })
        .match(scope).eq('status', 'pending').lte('expires_at', now)
      if (error) throw error
      return failure(410, 'La aprobación expiró')
    }

    if (resolution.decision === 'deny') {
      const { data, error } = await db.from('agent_approvals').update({
        ...actor, status: 'denied', resolved_at: now,
      }).match(scope).eq('status', 'pending').gt('expires_at', now).select('id').maybeSingle()
      if (error) throw error
      return data ? { ok: true } : failure(409, 'La aprobación cambió durante la operación')
    }

    if (!credential_id) return failure(403, 'La credencial original ya no autoriza esta acción')
    const { data: credential, error } = await db.from('agent_credentials').select('scopes, expires_at')
      .match({ id: credential_id, org_id, agent_id, status: 'active' }).maybeSingle()
    if (error) throw error
    if (!credential?.scopes?.includes(`${target}s:write`) ||
        (credential.expires_at && Date.parse(credential.expires_at) <= Date.now())) {
      return failure(403, 'La credencial original ya no autoriza esta acción')
    }
    const policy = await resolveActionClassification(org_id, agent_id, action_type, 'auto', { requirePolicyLookup: true })
    if (policy.classification === 'DISABLED') return failure(403, 'La política vigente deshabilitó esta acción')

    const proposal = approval.payload
    const { action: requestedAction, ...payload } = proposal
    if (requestedAction !== action_type) return failure(400, 'La acción no coincide con la aprobación')
    const commit = await action.prepare({ db, orgId: org_id }, payload).catch(async (error: unknown) => {
      if (error instanceof ResourceError && error.status === 404 && (target === 'unit' || target === 'contract')) {
        const { error: cancelError } = await db.from('agent_approvals').update({
          status: 'canceled', resolved_at: new Date().toISOString(),
        }).match(scope).eq('status', 'pending')
        if (cancelError) throw cancelError
      }
      throw error
    })
    const claim = crypto.randomUUID()
    const claimedAt = new Date().toISOString()
    const { data: claimed, error: claimError } = await db.from('agent_approvals').update({
      ...actor, status: 'granted', resolved_at: claimedAt, result: { execution: 'in_progress', claim },
    }).match(scope).eq('credential_id', credential_id).eq('status', 'pending')
      .gt('expires_at', claimedAt).select('payload').maybeSingle()
    let owned = claimed
    if (claimError || !owned) {
      const { data, error: readError } = await db.from('agent_approvals').select('payload')
        .match(scope).eq('status', 'granted').eq('result->>claim', claim).maybeSingle()
      if (readError || (claimError && !data)) throw readError ?? claimError
      if (!data) return failure(409, 'La aprobación cambió durante la operación')
      owned = data
    }

    const reopen = async () => {
      const { error: resetError } = await db.from('agent_approvals').update({
        status: 'pending', resolved_at: null, resolved_by: null, resolved_by_discord_user: null,
        resolution_note: null, result: null,
      }).match(scope).eq('status', 'granted').eq('result->>claim', claim)
      if (resetError) throw resetError
    }
    if (!isDeepStrictEqual(owned.payload, proposal)) {
      await reopen()
      return failure(409, 'La propuesta cambió durante la resolución')
    }

    let result: { id: string }
    try {
      result = await commit()
    } catch (error) {
      if (error instanceof ResourceError) {
        if (error.status === 404 && (target === 'unit' || target === 'contract')) {
          // El archivo pudo ganar después del reclamo. Esta orden ya no aplica.
          const { error: cancelError } = await db.from('agent_approvals').update({
            status: 'canceled', resolved_at: new Date().toISOString(), result: null,
          }).match(scope).eq('status', 'granted').eq('result->>claim', claim)
          if (cancelError) throw cancelError
        } else if (error.status < 500 || error.rolledBack) {
          await reopen()
        }
      }
      throw error
    }

    const saveReceipt = () => db.from('agent_approvals').update({
      result: { id: result.id, execution: 'audit_pending', claim },
    }).match(scope).eq('status', 'granted').eq('result->>claim', claim)
    const saved = await saveReceipt()
    if (saved.error) {
      const retry = await saveReceipt()
      if (retry.error) throw retry.error
    }
    return await finish(result, actor.resolved_by, claim)
  } catch (error) {
    if (error instanceof ResourceError) return failure(error.status, error.message)
    return failure(500, 'No se pudo confirmar el resultado o la auditoría de la aprobación')
  }
}
