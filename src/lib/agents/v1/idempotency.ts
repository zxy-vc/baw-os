// BaW OS — Idempotency middleware para v1 API
// Cachea respuestas por (org, agent, idempotency_key) durante 24h.
// Si llega el mismo Idempotency-Key con body distinto, devuelve 409 conflict.
//
// Atómica (#190): la clave se RESERVA antes de ejecutar el efecto, con un
// INSERT de un marcador «en curso» que respalda el UNIQUE (org_id, agent_id,
// idempotency_key) de la tabla. Dos reintentos simultáneos con la misma clave:
// uno gana la reserva y ejecuta; el otro recibe 409 idempotency_in_progress (o,
// si el primero ya terminó, la respuesta guardada). Al terminar, el ganador
// guarda la respuesta en su reserva. La reserva solo se LIBERA si está probado
// que no empezó ningún efecto (p.ej. DISABLED, o una excepción antes de
// ejecutar); el handler decide eso (handler.ts, effectStarted).
//
// Semántica «a lo más una vez»: una reserva en curso nunca se retoma sola, ni
// al vencer. Si la llamada terminó en 5xx después de intentar el efecto, o la
// función murió a media ejecución, no se sabe si el efecto ocurrió: la misma
// clave responde 409 en vez de re-ejecutar; el agente revisa y, si de verdad
// quiere repetir, usa otra clave. Una clave TERMINADA y vencida (24h) sí se
// puede reutilizar: se borra con compare-and-swap y se reserva en una fila
// nueva (id nuevo), así un dueño anterior tardío no puede escribir en ella.

import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { hashApiKey } from '@/lib/agents/auth'
import { HUMAN_PROOF_CLAIM_PREFIX } from './human-proof'

/** response_status del marcador de una reserva en curso. */
export const IDEMPOTENCY_IN_PROGRESS = 102

const TTL_MS = 24 * 60 * 60 * 1000
const MAX_ATTEMPTS = 3

export interface IdempotencyContext {
  orgId: string
  agentId: string
  credentialId: string
  endpoint: string
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  /**
   * Solo rutas con parámetros: la plantilla ('/v1/agents/:id/run') con la que
   * se guardaban las filas antes de #198. Una fila así se reconoce como la
   * misma operación solo si su respuesta guardada nombra el mismo destino.
   */
  legacyEndpoint?: string
}

/** ¿Una fila guardada con la plantilla vieja apunta al mismo destino concreto? */
function legacyRowTargets(ctx: IdempotencyContext, row: { endpoint: string; response_body: unknown }): boolean {
  if (!ctx.legacyEndpoint || row.endpoint !== ctx.legacyEndpoint) return false
  const agentId = (row.response_body as { data?: { agent_id?: unknown } } | null)?.data?.agent_id
  return typeof agentId === 'string' && agentId.length > 0 && ctx.endpoint.split('/').includes(agentId)
}

export interface IdempotencyHit {
  hit: true
  status: number
  body: unknown
}

/** Sin Idempotency-Key (key null) o con la clave ya reservada para esta llamada. */
export interface IdempotencyMiss {
  hit: false
  key: string | null
  bodyHash: string | null
  /** id de la fila reservada; null si no hubo Idempotency-Key. */
  reservationId: string | null
}

export type IdempotencyCheck =
  | IdempotencyHit
  | IdempotencyMiss
  | { conflict: true }
  | { reserved: true }
  | { inProgress: true }
  | { unavailable: true }

function placeholder(ctx: IdempotencyContext, key: string, bodyHash: string, id?: string) {
  return {
    ...(id ? { id } : {}),
    org_id: ctx.orgId,
    agent_id: ctx.agentId,
    credential_id: ctx.credentialId,
    idempotency_key: key,
    endpoint: ctx.endpoint,
    method: ctx.method,
    request_hash: bodyHash,
    response_status: IDEMPOTENCY_IN_PROGRESS,
    response_body: { state: 'in_progress' } as object,
    expires_at: new Date(Date.now() + TTL_MS).toISOString(),
  }
}

/**
 * Lee Idempotency-Key y, si es nueva, la reserva atómicamente. Devuelve:
 *  - miss con reservationId: esta llamada es dueña de la clave y debe terminar
 *    con persistIdempotency (o releaseIdempotency si no hay respuesta que guardar);
 *  - hit: respuesta guardada de una llamada anterior con el mismo body;
 *  - conflict: misma clave con otro body; inProgress: otra llamada la tiene;
 *  - reserved: prefijo reservado; unavailable: no se pudo reservar (falla cerrado).
 */
export async function checkIdempotency(
  req: NextRequest,
  ctx: IdempotencyContext,
  rawBody: string
): Promise<IdempotencyCheck> {
  const key = req.headers.get('idempotency-key')?.trim()
  if (!key) return { hit: false, key: null, bodyHash: null, reservationId: null }
  // Prefijo reservado para los reclamos de prueba humana (#174): un cliente no
  // puede leerlos, ocuparlos ni sobrescribirlos con su Idempotency-Key.
  if (key.toLowerCase().startsWith(HUMAN_PROOF_CLAIM_PREFIX)) return { reserved: true }

  const bodyHash = await hashApiKey(rawBody) // SHA-256 helper reutilizado
  const supabase = createServiceClient()

  // Un id por INVOCACIÓN (no por intento): si un INSERT anterior de esta misma
  // llamada se confirma tarde, la fila que encontremos traerá NUESTRO id.
  const reservationId = crypto.randomUUID()

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // 1. Intentar reservar (INSERT, no upsert: el UNIQUE decide quién gana).
    const { data: inserted, error: insertErr } = await supabase
      .from('idempotency_keys')
      .insert(placeholder(ctx, key, bodyHash, reservationId))
      .select('id')
      .single()
    if (!insertErr && inserted) return { hit: false, key, bodyHash, reservationId }
    if ((insertErr as { code?: string } | null)?.code !== '23505') {
      const { data: mine, error: mineErr } = await supabase
        .from('idempotency_keys')
        .select('id')
        .eq('id', reservationId)
        .eq('org_id', ctx.orgId)
        .eq('agent_id', ctx.agentId)
        .eq('idempotency_key', key)
        .maybeSingle()
      if (mineErr) return { unavailable: true }
      if (mine) return { hit: false, key, bodyHash, reservationId }
      continue // no se insertó: reintentar (acotado por MAX_ATTEMPTS)
    }

    // 2. La clave ya existe: decidir con la fila guardada.
    const { data: existing, error: readErr } = await supabase
      .from('idempotency_keys')
      .select('id, endpoint, method, request_hash, response_status, response_body, expires_at')
      .eq('org_id', ctx.orgId)
      .eq('agent_id', ctx.agentId)
      .eq('idempotency_key', key)
      .maybeSingle()
    if (readErr) return { unavailable: true }
    if (!existing) continue // la liberaron entre el INSERT y la lectura: reintentar

    const row = existing as {
      id: string
      endpoint: string
      method: string
      request_hash: string
      response_status: number
      response_body: unknown
      expires_at: string
    }

    // Es nuestra (un INSERT previo de esta invocación se confirmó tarde).
    if (row.id === reservationId) return { hit: false, key, bodyHash, reservationId }

    // 3. Vencida. Una reserva EN CURSO no se retoma nunca (su efecto es
    //    incierto). Una terminada se borra con compare-and-swap (misma fila,
    //    mismo vencimiento, mismo estado) y se vuelve a reservar con INSERT:
    //    fila nueva, id nuevo, y el UNIQUE decide entre reintentos concurrentes.
    if (new Date(row.expires_at).getTime() < Date.now()) {
      if (row.response_status === IDEMPOTENCY_IN_PROGRESS) return { inProgress: true }
      await supabase
        .from('idempotency_keys')
        .delete()
        .eq('id', row.id)
        .eq('expires_at', row.expires_at)
        .eq('response_status', row.response_status)
      continue
    }

    // Misma clave en otro endpoint/método, o con otro body = conflict (no se
    // devuelve la respuesta de otra operación).
    const sameOp = (row.endpoint === ctx.endpoint || legacyRowTargets(ctx, row)) && row.method === ctx.method
    if (!sameOp) return { conflict: true }
    if (row.request_hash !== bodyHash) return { conflict: true }
    // Otra llamada con esta clave sigue en curso.
    if (row.response_status === IDEMPOTENCY_IN_PROGRESS) return { inProgress: true }
    // Hit: devolver respuesta cacheada
    return { hit: true, status: row.response_status, body: row.response_body }
  }
  return { unavailable: true }
}

function reservationFilter<T extends { eq: (k: string, v: unknown) => T }>(
  q: T,
  ctx: IdempotencyContext,
  miss: IdempotencyMiss
): T {
  return q
    .eq('id', miss.reservationId)
    .eq('org_id', ctx.orgId)
    .eq('agent_id', ctx.agentId)
    .eq('idempotency_key', miss.key)
    .eq('response_status', IDEMPOTENCY_IN_PROGRESS)
}

/**
 * Guarda la respuesta (< 500) en la reserva de esta llamada. Lanza si no pudo:
 * el llamador deja entonces la reserva en curso (no la libera).
 */
export async function persistIdempotency(
  ctx: IdempotencyContext,
  miss: IdempotencyMiss,
  responseStatus: number,
  responseBody: unknown
): Promise<void> {
  if (!miss.reservationId || !miss.key) return
  if (responseStatus >= 500) throw new Error('5xx responses are not cached')

  const supabase = createServiceClient()
  const { error } = await reservationFilter(
    supabase.from('idempotency_keys').update({
      response_status: responseStatus,
      response_body: responseBody as object,
      expires_at: new Date(Date.now() + TTL_MS).toISOString(),
    }),
    ctx,
    miss
  )
  if (error) throw error
}

/**
 * Libera la reserva. SOLO cuando está probado que no empezó ningún efecto.
 * Solo borra el marcador en curso de ESTA reserva (por id).
 */
export async function releaseIdempotency(ctx: IdempotencyContext, miss: IdempotencyMiss): Promise<void> {
  if (!miss.reservationId || !miss.key) return
  const supabase = createServiceClient()
  await reservationFilter(supabase.from('idempotency_keys').delete(), ctx, miss)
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

/** Otra llamada con la misma Idempotency-Key sigue en curso (o murió a media ejecución). */
export function idempotencyInProgressResponse(): NextResponse {
  return NextResponse.json(
    {
      success: false,
      error: {
        code: 'idempotency_in_progress',
        message:
          'Otra llamada con este Idempotency-Key está en curso. Reintenta en unos segundos con la misma clave; ' +
          'si sigue igual, la llamada anterior pudo haberse ejecutado: revisa antes de usar otra clave.',
      },
    },
    { status: 409 }
  )
}
