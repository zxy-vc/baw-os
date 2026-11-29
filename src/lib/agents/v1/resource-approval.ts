import { z } from 'zod'
import type { DispatchContext, DispatchResult } from './dispatcher'
import { resolveActionClassification } from './classifier'
import { ResourceError, type ResourceAction, type ResourceContext } from './resource-write'

type Payload = Record<string, unknown>

export async function dispatchResourceAction(
  db: ResourceContext['db'],
  ctx: DispatchContext,
  action: ResourceAction,
): Promise<DispatchResult> {
  const resolver = z.string().uuid().safeParse(ctx.resolvedBy)
  if (!resolver.success) {
    return { ok: false, error: 'Esta aprobación requiere una sesión humana en el panel', errorStatus: 403 }
  }

  const approvalQuery = () => db.from('agent_approvals')
  const target = { id: ctx.approvalId, org_id: ctx.orgId, agent_id: ctx.agentId, action_type: ctx.actionType }
  const { data: approval, error: loadError } = await approvalQuery()
    .select('status, expires_at, credential_id, payload, result').match(target).maybeSingle()
  if (loadError) return { ok: false, error: 'No se pudo consultar la aprobación' }
  if (!approval) return { ok: false, error: 'Aprobación no encontrada', errorStatus: 404 }

  const entityType = ctx.actionType.split('.')[0]
  const previous = approval.result as { id?: string; error?: string } | null
  if (approval.status === 'granted' && previous?.id) {
    return { ok: true, result: { id: previous.id }, entityType, entityId: previous.id, replayed: true }
  }
  if (approval.status !== 'pending') {
    return {
      ok: false, errorStatus: 409,
      error: previous?.error ?? 'La aprobación ya se resolvió o su ejecución sigue en curso',
    }
  }
  if (Date.parse(approval.expires_at as string) <= Date.now()) {
    return { ok: false, error: 'La aprobación expiró', errorStatus: 410 }
  }
  if (!approval.credential_id) {
    return { ok: false, error: 'La credencial original ya no existe', errorStatus: 403 }
  }

  const { data: credential, error: credentialError } = await db.from('agent_credentials')
    .select('scopes, expires_at')
    .eq('id', approval.credential_id)
    .eq('org_id', ctx.orgId)
    .eq('agent_id', ctx.agentId)
    .eq('status', 'active')
    .maybeSingle()
  if (credentialError) return { ok: false, error: 'No se pudo revalidar la credencial' }
  const scopes = credential?.scopes as string[] | undefined
  if (
    !credential ||
    (credential.expires_at && Date.parse(credential.expires_at) <= Date.now()) ||
    !(scopes?.includes(`${entityType}s:write`) || scopes?.includes('*'))
  ) {
    return { ok: false, error: 'La credencial original ya no autoriza esta acción', errorStatus: 403 }
  }
  let classification
  try {
    ({ classification } = await resolveActionClassification(
      ctx.orgId, ctx.agentId, ctx.actionType, 'auto', { requirePolicyLookup: true },
    ))
  } catch {
    return { ok: false, error: 'No se pudo verificar la política del agente' }
  }
  if (classification === 'DISABLED') {
    return { ok: false, error: 'La política vigente deshabilitó esta acción', errorStatus: 403 }
  }

  const { action: requestedAction, ...payload } = (approval.payload ?? {}) as Payload
  if (requestedAction !== undefined && requestedAction !== ctx.actionType) {
    return { ok: false, error: 'La acción no coincide con la aprobación', errorStatus: 400 }
  }

  // "granted" registra la decisión humana. El resultado distingue una
  // ejecución en curso de una que ya terminó. Solo pending admite denegación.
  const now = new Date().toISOString()
  const { data: claim, error: claimError } = await approvalQuery().update({
    status: 'granted',
    resolved_at: now,
    resolved_by: resolver.data,
    resolution_note: ctx.resolutionNote ?? null,
    result: { state: 'executing' },
  }).match(target).eq('status', 'pending').gt('expires_at', now).select('id').maybeSingle()
  if (claimError) return { ok: false, error: 'No se pudo registrar la aprobación' }
  if (!claim) return { ok: false, error: 'La aprobación cambió durante la operación', errorStatus: 409 }

  const finish = (fields: Payload) => approvalQuery().update(fields)
    .match(target).eq('status', 'granted').eq('resolved_by', resolver.data).eq('resolved_at', now)
  let result: { id: string }
  let writeStarted = false
  try {
    const commit = await action.prepare({ db, ...ctx }, payload)
    writeStarted = true
    result = await commit()
  } catch (error) {
    const failure = executionError(error)
    const retryable = !writeStarted || (failure.errorStatus !== undefined && failure.errorStatus < 500)
    // Un conflicto conocido precede al commit y puede reintentarse. Un fallo
    // incierto conserva la decisión para evitar una segunda ejecución.
    const { error: finishError } = await finish({
      ...(retryable ? { status: 'pending', resolved_at: null, resolved_by: null } : {}),
      result: { error: failure.error },
    })
    if (finishError) return { ok: false, error: 'No se pudo confirmar el resultado de la aprobación' }
    return failure
  }

  const { error: finishError } = await finish({ result })
  if (finishError) {
    return { ok: false, error: 'El cambio se ejecutó y el resultado quedó sin confirmar', entityType, entityId: result.id }
  }
  return { ok: true, result, entityType, entityId: result.id }
}

function executionError(error: unknown): DispatchResult {
  if (error instanceof ResourceError) {
    return { ok: false, error: error.message, errorStatus: error.status }
  }
  return { ok: false, error: 'No se pudo verificar o ejecutar la acción aprobada' }
}
