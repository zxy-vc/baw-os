// BaW OS — Idempotency middleware para v1 API
// Cachea respuestas por (org, agent, idempotency_key) durante 24h.
// Si llega el mismo Idempotency-Key con body distinto, devuelve 409 conflict.

import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { hashApiKey } from '@/lib/agents/auth'
import { v1Error, v1Ok } from './responses'
import { auditResourcePatch, type PatchReceipt } from './resource-audit'
// Separa las claves con reserva atómica de las que escribe el caché legacy.
const RESOURCE_KEY_PREFIX = 'v1-resource:'
const RESOURCE_REQUEST_PREFIX = RESOURCE_KEY_PREFIX + 'request:'

export interface IdempotencyContext {
  orgId: string
  agentId: string
  credentialId: string
  endpoint: string
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'
}

export interface IdempotencyHit {
  hit: true
  status: number
  body: unknown
}

export interface IdempotencyMiss {
  hit: false
  key: string | null
  bodyHash: string | null
}

/**
 * Lee Idempotency-Key del header y busca cache. Devuelve hit con respuesta
 * cacheada o miss con la info necesaria para guardar después.
 */
export async function checkIdempotency(
  req: NextRequest,
  ctx: IdempotencyContext,
  rawBody: string
): Promise<IdempotencyHit | IdempotencyMiss | { conflict: true }> {
  const key = req.headers.get('idempotency-key')?.trim()
  if (!key) return { hit: false, key: null, bodyHash: null }
  if (key.startsWith(RESOURCE_KEY_PREFIX)) return { conflict: true }

  const bodyHash = await hashApiKey(rawBody) // SHA-256 helper reutilizado

  const supabase = createServiceClient()
  const { data: existing } = await supabase
    .from('idempotency_keys')
    .select('id, request_hash, response_status, response_body, expires_at')
    .eq('org_id', ctx.orgId)
    .eq('agent_id', ctx.agentId)
    .eq('idempotency_key', key)
    .maybeSingle()

  if (!existing) {
    return { hit: false, key, bodyHash }
  }

  // Si expiró, ignoramos y reusamos el slot
  const expired = new Date(existing.expires_at as string).getTime() < Date.now()
  if (expired) {
    return { hit: false, key, bodyHash }
  }

  // Mismo key + body distinto = conflict
  if (existing.request_hash !== bodyHash) {
    return { conflict: true }
  }

  // Hit: devolver respuesta cacheada
  return {
    hit: true,
    status: existing.response_status as number,
    body: existing.response_body,
  }
}

/**
 * Guarda la respuesta en cache idempotente. Llamar después de generar la
 * respuesta exitosamente (status < 500).
 */
export async function persistIdempotency(
  ctx: IdempotencyContext,
  key: string,
  bodyHash: string,
  responseStatus: number,
  responseBody: unknown
): Promise<void> {
  if (responseStatus >= 500) return // no cacheamos errores transitorios

  const supabase = createServiceClient()
  await supabase.from('idempotency_keys').upsert(
    {
      org_id: ctx.orgId,
      agent_id: ctx.agentId,
      credential_id: ctx.credentialId,
      idempotency_key: key,
      endpoint: ctx.endpoint,
      method: ctx.method,
      request_hash: bodyHash,
      response_status: responseStatus,
      response_body: responseBody as object,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    },
    { onConflict: 'org_id,agent_id,idempotency_key' }
  )
}

/**
 * Helper para responder con conflict de idempotency.
 */
export function idempotencyConflictResponse(): NextResponse {
  return NextResponse.json(
    {
      success: false,
      error: {
        code: 'idempotency_conflict',
        message:
          'Idempotency-Key ya fue usado con un body distinto en las últimas 24h.',
      },
    },
    { status: 409 }
  )
}

export interface ResourceWriteGuard {
  markStarted: (effect?: 'approval') => Promise<() => Promise<void>>
  record: (receipt: PatchReceipt) => Promise<void>
  id: string
  resumingApproval: boolean
}

const RESERVED = 101
const EXECUTING = 102
const AUDIT_PENDING = 103
const cacheDeadline = () => new Date(Date.now() + 86_400_000).toISOString()

export function isConfirmedRollback(code?: string) {
  return code === '40001' || code === '40P01'
}

/**
 * La clave única reclama la solicitud. Si el PATCH ya devolvió el id de la
 * fila, un reintento puede completar la auditoría, nunca repetir la escritura.
 */
export async function runIdempotentWrite(
  req: NextRequest,
  ctx: IdempotencyContext,
  run: (guard: ResourceWriteGuard) => Promise<NextResponse>,
): Promise<NextResponse> {
  const key = req.headers.get('idempotency-key')?.trim()
  if (!key || key.length > 200 || key.startsWith(RESOURCE_KEY_PREFIX)) {
    return v1Error('invalid_idempotency_key', 'Se requiere Idempotency-Key válido de hasta 200 caracteres')
  }

  try {
    const db = createServiceClient()
    const hash = await hashApiKey(JSON.stringify([ctx.method, ctx.endpoint, await req.clone().text()]))
    const scope = {
      org_id: ctx.orgId, agent_id: ctx.agentId, idempotency_key: RESOURCE_REQUEST_PREFIX + key,
    }
    const keys = () => db.from('idempotency_keys')
    const now = new Date()
    let id = crypto.randomUUID()
    let resumingApproval = false
    const { error: cleanupError } = await keys().delete().match(scope).lte('expires_at', now.toISOString())
    if (cleanupError) throw cleanupError
    const { data: claim, error: claimError } = await keys()
      .upsert({
        id,
        ...scope,
        credential_id: ctx.credentialId,
        endpoint: ctx.endpoint,
        method: ctx.method,
        request_hash: hash,
        response_status: RESERVED,
        response_body: {},
        created_at: now.toISOString(),
        // La reserva puede recuperarse aunque se pierda su acuse:
        // todavía no autoriza efectos.
        expires_at: new Date(now.getTime() + 60_000).toISOString(),
      }, { onConflict: 'org_id,agent_id,idempotency_key', ignoreDuplicates: true })
      .select('id')
      .maybeSingle()

    const completeAudit = async (id: string, receipt: PatchReceipt) => {
      await auditResourcePatch(db, ctx, id, receipt)
      const response = v1Ok({ id: receipt.entityId })
      const { error } = await keys().update({
        response_status: 200, response_body: await response.clone().json(), expires_at: cacheDeadline(),
      }).match(scope).eq('id', id).eq('response_status', AUDIT_PENDING)
      if (error) throw error
      return response
    }

    const readRequest = () => keys()
      .select('id, credential_id, request_hash, response_status, response_body').match(scope).single()

    if (claimError || !claim) {
      const { data: existing, error } = await readRequest()
      if (error || !existing) throw error ?? claimError
      if (existing.request_hash !== hash) return idempotencyConflictResponse()
      // Solo el intento dueño de la reserva puede continuar tras perder el acuse.
      if (existing.id !== id || existing.response_status !== RESERVED) {
        if (existing.response_status === EXECUTING && existing.response_body?.effect === 'approval' &&
            existing.credential_id === ctx.credentialId) {
          // El INSERT pendiente usa la misma PK en cada intento.
          id = existing.id
          resumingApproval = true
        } else if (existing.response_status === RESERVED || existing.response_status === EXECUTING) {
          return v1Error('request_in_progress', 'La operación está en curso o su resultado sigue sin confirmar', 409)
        } else if (existing.response_status === AUDIT_PENDING) {
          return await completeAudit(existing.id as string, existing.response_body as PatchReceipt)
        } else {
          return NextResponse.json(existing.response_body, { status: existing.response_status })
        }
      }
    }

    let confirmed = false
    const release = async (phase = RESERVED) => {
      const { error } = await keys().delete().match(scope).eq('id', id).eq('response_status', phase)
      if (error) throw error
    }
    let response: NextResponse
    try {
      response = await run({
        markStarted: async (effect) => {
          // A partir de este CAS, purgar la clave podría repetir una escritura.
          const { data, error } = await keys().update({
            response_status: EXECUTING, response_body: effect ? { effect } : {}, expires_at: 'infinity',
          }).match(scope).eq('id', id).eq('response_status', RESERVED)
            .gt('expires_at', new Date().toISOString()).select('id').maybeSingle()
          if (error || !data) {
            const { data: current, error: readError } = await keys()
              .select('response_status').match(scope).eq('id', id).maybeSingle()
            if (readError || current?.response_status !== EXECUTING) {
              throw error ?? readError ?? new Error('La reserva de la escritura venció')
            }
          }
          return () => release(EXECUTING)
        },
        id,
        resumingApproval,
        record: async (receipt) => {
          const saveReceipt = () => keys().update({
            response_status: AUDIT_PENDING, response_body: receipt,
          }).match(scope).eq('id', id).eq('response_status', EXECUTING)
          const first = await saveReceipt()
          if (first.error) {
            const retry = await saveReceipt()
            if (retry.error) throw retry.error
          }
          confirmed = true
          await completeAudit(id, receipt)
        },
      })
    } catch (error) {
      await release()
      throw error
    }

    if (response.status >= 500) {
      await release()
    } else if (resumingApproval && response.status === 403) {
      // La política pudo cambiar mientras otro intento publicaba con la misma PK.
      return response
    } else if (!confirmed) {
      const { error } = await keys().update({
        response_status: response.status,
        response_body: await response.clone().json(),
        expires_at: cacheDeadline(),
      }).match(scope).eq('id', id).in('response_status', [RESERVED, EXECUTING])
      if (error) console.error('v1 idempotency response persistence failed', error.code)
    }
    return response
  } catch {
    return v1Error('idempotency_unavailable', 'No se pudo confirmar el estado de la operación', 503)
  }
}
