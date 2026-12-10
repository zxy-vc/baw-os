// BaW OS — High-level wrapper para endpoints v1 (read + write)
// Compone: auth → idempotency → classifier → ejecución → audit + cache.
//
// Uso típico (read):
//   export const GET = v1Read({
//     scopes: ['units:read'],
//     handler: async ({ ctx, req }) => { ... return v1Ok([...]) }
//   })
//
// Uso típico (write con possible approval):
//   export const POST = v1Write({
//     scopes: ['incidents:write'],
//     actionType: 'incident.create',
//     handler: async ({ ctx, body }) => { ... return v1Ok(row) }
//   })

import { NextRequest, NextResponse } from 'next/server'
import {
  authenticateAgentRequest,
  agentAuthErrorResponse,
  type AgentAuthResult,
} from '@/lib/agents/auth'
import { v1Error, v1Pending, v1Disabled } from './responses'
import {
  checkIdempotency,
  idempotencyConflictResponse,
  idempotencyInProgressResponse,
  persistIdempotency,
  releaseIdempotency,
  type IdempotencyMiss,
} from './idempotency'
import {
  resolveActionClassification,
  type ResolvedClassification,
  type TriggerSource,
} from './classifier'
import { claimHumanProof, verifyHumanTrigger } from './human-proof'
import { createServiceClient } from '@/lib/supabase'
import { hashApiKey } from '@/lib/agents/auth'
import { forbiddenAgentScopes } from '@/lib/agents/issuable-scopes'

export interface V1HandlerCtx {
  auth: AgentAuthResult
  req: NextRequest
}

export interface V1WriteHandlerCtx<TBody = unknown> extends V1HandlerCtx {
  body: TBody
  classification: ResolvedClassification
  /**
   * Cuando classification === 'AUTO' y la acción es exitosa, llamar a
   * recordAction para auditar. Si is REQUIRE_APPROVAL, la acción se difiere
   * (no llamar handler todavía); el caller del wrapper devuelve v1Pending.
   */
  recordAction: (input: {
    actionType: string
    entityType?: string
    entityId?: string
    payload?: Record<string, unknown>
    result?: Record<string, unknown>
    status?: 'ok' | 'failed' | 'skipped'
    error?: string
  }) => Promise<void>
}

/**
 * Ruta v1 exportada como GET/POST. Además de ser el handler HTTP, expone
 * `withAuth`: el mismo núcleo (scopes, idempotencia, clasificador, auditoría)
 * para una identidad que ya se autenticó por otro medio — p.ej. /api/mcp, que
 * autentica por API key hoy y por OAuth después. REST y MCP comparten camino.
 */
export type V1Route = ((req: NextRequest) => Promise<NextResponse>) & {
  withAuth: (auth: AgentAuthResult, req: NextRequest) => Promise<NextResponse>
}

function asV1Route(
  scopes: string[],
  run: (auth: AgentAuthResult, req: NextRequest) => Promise<NextResponse>
): V1Route {
  // withAuth revalida scopes: quien autentique por fuera no puede saltárselos.
  // Mismas reglas que authenticateAgentRequest (#175): una identidad con '*' o
  // approvals:resolve se rechaza entera, y '*' no es comodín.
  const withAuth = async (auth: AgentAuthResult, req: NextRequest) => {
    const forbidden = forbiddenAgentScopes(auth.scopes)
    if (forbidden.length > 0) {
      return agentAuthErrorResponse({
        ok: false,
        status: 403,
        code: 'forbidden_credential_scope',
        message: `Credential carries scopes that agents can no longer hold: ${forbidden.join(', ')}`,
      })
    }
    const missing = scopes.filter((s) => !auth.scopes.includes(s))
    if (missing.length > 0) {
      return agentAuthErrorResponse({
        ok: false,
        status: 403,
        code: 'forbidden_scope',
        message: `Missing required scopes: ${missing.join(', ')}`,
      })
    }
    return run(auth, req)
  }
  const route = async (req: NextRequest): Promise<NextResponse> => {
    const auth = await authenticateAgentRequest(req, scopes)
    if (!auth.ok) return agentAuthErrorResponse(auth)
    return run(auth, req)
  }
  return Object.assign(route, { withAuth })
}

/**
 * Wrapper para endpoints read.
 */
export function v1Read(opts: {
  scopes: string[]
  actionType?: string
  handler: (ctx: V1HandlerCtx) => Promise<NextResponse>
}): V1Route {
  return asV1Route(opts.scopes, async (auth, req) => {
    try {
      if (opts.actionType) {
        const { classification } = await resolveActionClassification(
          auth.orgId, auth.agentId, opts.actionType, 'auto', { requirePolicyLookup: true },
        )
        if (classification === 'DISABLED') return v1Disabled()
        if (classification === 'REQUIRE_APPROVAL') {
          return v1Error('approval_required', 'La política de la organización restringe esta lectura', 403)
        }
      }
      return await opts.handler({ auth, req })
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'unknown error'
      return v1Error('internal_error', msg, 500)
    }
  })
}

/**
 * Wrapper para endpoints write con classifier + idempotency + approval flow.
 */
export function v1Write<TBody = Record<string, unknown>>(opts: {
  scopes: string[]
  actionType: string
  endpoint: string // p.ej. '/v1/incidents'
  method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  /**
   * Validador opcional del body. Lanza v1Error si inválido.
   */
  validate?: (body: unknown) => TBody
  /**
   * Handler que ejecuta la acción cuando ya está autorizada (AUTO o approval granted).
   */
  handler: (ctx: V1WriteHandlerCtx<TBody>) => Promise<NextResponse>
}): V1Route {
  const method = opts.method || 'POST'
  return asV1Route(opts.scopes, async (auth, req) => {
    // Parse body
    let rawBody = ''
    let parsed: unknown = {}
    try {
      rawBody = await req.text()
      parsed = rawBody.length > 0 ? JSON.parse(rawBody) : {}
    } catch {
      return v1Error('invalid_json', 'Body must be valid JSON', 400)
    }

    let body: TBody
    try {
      body = opts.validate ? opts.validate(parsed) : (parsed as TBody)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'invalid body'
      return v1Error('invalid_body', msg, 400)
    }

    const idCtx = {
      orgId: auth.orgId,
      agentId: auth.agentId,
      credentialId: auth.credentialId,
      // Rutas con parámetros (p.ej. '/v1/agents/:id/run'): la identidad de la
      // operación incluye el destino concreto, así la misma clave en otro
      // destino da conflict en vez de devolver la respuesta del primero.
      endpoint: opts.endpoint.includes(':')
        ? req.nextUrl.pathname.replace(/^\/api(?=\/v1\/)/, '')
        : opts.endpoint,
      ...(opts.endpoint.includes(':') ? { legacyEndpoint: opts.endpoint } : {}),
      method,
    }

    // Idempotency: reserva atómica de la clave ANTES de cualquier efecto (#190).
    const idem = await checkIdempotency(req, idCtx, rawBody)
    if ('conflict' in idem) return idempotencyConflictResponse()
    if ('reserved' in idem) {
      return v1Error('invalid_idempotency_key', 'Idempotency-Key uses a reserved prefix', 400)
    }
    if ('inProgress' in idem) return idempotencyInProgressResponse()
    if ('unavailable' in idem) {
      return v1Error('idempotency_unavailable', 'Could not reserve the Idempotency-Key; retry later', 503)
    }
    if (idem.hit) {
      return NextResponse.json(idem.body, { status: idem.status })
    }
    const miss: IdempotencyMiss = idem

    // Toda salida desde aquí pasa por finish(). Reglas (a lo más una vez):
    //  - antes de intentar el efecto (effectStarted=false), si no hay nada que
    //    guardar (DISABLED, excepción): se LIBERA la reserva;
    //  - después de intentarlo, un 5xx es incierto (p.ej. el INSERT se confirmó
    //    y se perdió la respuesta): la reserva queda «en curso» y la misma clave
    //    responde 409, nunca re-ejecuta;
    //  - una respuesta < 500 se guarda; si guardarla falla, queda «en curso».
    let effectStarted = false
    const finish = async (response: NextResponse, cache = true): Promise<NextResponse> => {
      if (!miss.reservationId) return response
      if (!effectStarted && (!cache || response.status >= 500)) {
        await releaseIdempotency(idCtx, miss)
        return response
      }
      if (response.status >= 500) return response
      try {
        await persistIdempotency(idCtx, miss, response.status, await response.clone().json())
      } catch {
        // la reserva queda en curso
      }
      return response
    }

    try {
      // Origen del disparo: el skill manda `x-baw-trigger: human` cuando la acción
      // es una solicitud directa de un owner/admin (chat in-app o Discord), o
      // `auto` (default) cuando la detonó un trigger externo/autónomo. Ver
      // classifier. `human` NO es autodeclarable (#174): solo cuenta con una
      // prueba verificable en el servidor (`x-baw-interaction-id` → interacción
      // abierta, misma org y agente, creada por owner/admin; ver human-proof.ts).
      // Sin prueba, se ignora y la acción se clasifica como 'auto'.
      const triggerHeader = (req.headers.get('x-baw-trigger') || '').trim().toLowerCase()
      let triggerSource: TriggerSource = 'auto'
      let humanInteractionId: string | null = null
      let humanProof: { interactionId: string; claimKey: string } | null = null
      if (triggerHeader === 'human') {
        const proof = await verifyHumanTrigger(auth, req)
        if (proof.ok) {
          triggerSource = 'human'
          humanInteractionId = proof.interactionId
          humanProof = proof
        }
      }

      const runInput = () =>
        ({
          endpoint: opts.endpoint,
          action_type: opts.actionType,
          trigger_source: triggerSource,
          ...(humanInteractionId ? { human_interaction_id: humanInteractionId } : {}),
        }) as Record<string, unknown>

      // Classifier
      let classification = await resolveActionClassification(
        auth.orgId,
        auth.agentId,
        opts.actionType,
        triggerSource
      )

      // La prueba humana es de UN solo uso (#174): si es lo que baja la acción a
      // AUTO, se reclama atómicamente (claimHumanProof) y, ya con el reclamo, se
      // revalida (la interacción pudo cerrarse o el autor perder el rol entre la
      // verificación y el reclamo). Si algo falla, la acción vuelve a lo que era
      // antes de la excepción humana —REQUIRE_APPROVAL, la única clasificación
      // que esa excepción baja— sin volver a consultar la política.
      if (classification.source === 'human_initiated' && humanProof) {
        const claimed = await claimHumanProof(idCtx, humanProof)
        const recheck = claimed ? await verifyHumanTrigger(auth, req) : null
        if (!claimed || !recheck?.ok || recheck.claimKey !== humanProof.claimKey) {
          triggerSource = 'auto'
          humanInteractionId = null
          classification = {
            classification: 'REQUIRE_APPROVAL',
            source: 'default',
            autonomyLevel: classification.autonomyLevel,
          }
        }
      }

      if (classification.classification === 'DISABLED') {
        return finish(v1Disabled(), false)
      }

      // REQUIRE_APPROVAL → encolar y devolver 202
      if (classification.classification === 'REQUIRE_APPROVAL') {
        const supabase = createServiceClient()
        effectStarted = true
        const { data: approval, error: insertErr } = await supabase
          .from('agent_approvals')
          .insert({
            org_id: auth.orgId,
            agent_id: auth.agentId,
            credential_id: auth.credentialId,
            action_type: opts.actionType,
            resource_type: opts.actionType.split('.')[0],
            payload: body as object,
            reason: (req.headers.get('x-baw-reason') || '').slice(0, 500) || null,
          })
          .select('id, expires_at')
          .single()
        if (insertErr || !approval) {
          return finish(
            v1Error('approval_enqueue_failed', insertErr?.message || 'failed to enqueue approval', 500)
          )
        }
        return finish(v1Pending(approval.id as string, approval.expires_at as string))
      }

      // AUTO o LOG → ejecutar y auditar
      const supabase = createServiceClient()

      // Crear un agent_run sintético para esta llamada API directa (lazy: solo
      // si la acción se va a ejecutar). Permite cumplir FK NOT NULL en
      // agent_actions.run_id y mantiene auditoría unificada con runs programados.
      let runIdCache: string | null = null
      const ensureRun = async (): Promise<string | null> => {
        if (runIdCache) return runIdCache
        const { data: run, error: runErr } = await supabase
          .from('agent_runs')
          .insert({
            org_id: auth.orgId,
            agent_id: auth.agentId,
            triggered_by: 'agent',
            status: 'running',
            input: runInput() as object,
          })
          .select('id')
          .single()
        if (runErr || !run) return null
        runIdCache = run.id as string
        return runIdCache
      }

      const recordAction: V1WriteHandlerCtx['recordAction'] = async (a) => {
        const runId = await ensureRun()
        if (!runId) return // si no hay run no podemos auditar (FK NOT NULL)
        await supabase.from('agent_actions').insert({
          run_id: runId,
          org_id: auth.orgId,
          agent_id: auth.agentId,
          action_type: a.actionType,
          entity_type: a.entityType ?? null,
          entity_id: a.entityId ?? null,
          status: a.status ?? 'ok',
          payload: (a.payload || {}) as object,
          result: (a.result || {}) as object,
          error: a.error ?? null,
        })
      }

      let response: NextResponse
      effectStarted = true
      try {
        response = await opts.handler({
          auth,
          req,
          body,
          classification,
          recordAction,
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'handler error'
        // Cerrar run con failed si fue creado
        if (runIdCache) {
          await supabase
            .from('agent_runs')
            .update({ status: 'failed', finished_at: new Date().toISOString(), error: msg })
            .eq('id', runIdCache)
        }
        return finish(v1Error('handler_error', msg, 500))
      }

      // Cerrar run como succeeded si se creó
      if (runIdCache) {
        const finalStatus = response.status >= 400 ? 'failed' : 'succeeded'
        await supabase
          .from('agent_runs')
          .update({ status: finalStatus, finished_at: new Date().toISOString() })
          .eq('id', runIdCache)
      }

      return finish(response)
    } catch (e) {
      // Excepción inesperada: liberar solo si no empezó ningún efecto.
      if (!effectStarted) await releaseIdempotency(idCtx, miss)
      throw e
    }
  })
}

// Re-export para conveniencia
export { hashApiKey }
