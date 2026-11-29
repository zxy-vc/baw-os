// BaW OS — Prueba de origen humano para `x-baw-trigger: human` (#174).
//
// El clasificador baja REQUIRE_APPROVAL a AUTO cuando la acción la pidió un
// humano (modelo de autonomía de Fran). Antes bastaba con que la credencial
// mandara `x-baw-trigger: human`: cualquier credencial con un scope de
// escritura podía autodeclararse humana y saltarse la aprobación.
//
// Ahora `human` solo vale con una prueba que el servidor puede verificar: el
// header `x-baw-interaction-id` con el id (uuid) de una fila de
// agent_interactions que cumpla TODO esto:
//   - es de la misma org y del mismo agente que la credencial;
//   - sigue abierta (received | processing | deferred): al cerrarla con
//     PATCH /v1/interactions/:id deja de servir;
//   - es reciente (HUMAN_PROOF_MAX_AGE_MS desde created_at, que pone la BD);
//   - la creó un usuario de BaW que HOY es owner/admin activo de la org o
//     platform admin (canCommandAgents, la misma regla que deja escribir en el
//     chat; se revalida en cada escritura, así que quitar el rol apaga sus
//     interacciones abiertas):
//       · chat in-app (channel 'app', 'chat_message'): created_by_user_id;
//       · Discord (channel 'discord', 'APPLICATION_COMMAND'): el usuario de
//         BaW al que DISCORD_ADMIN_USER_IDS mapea su discord_user_id
//         (`<discord_id>:<baw_user_uuid>`), y la org es DISCORD_DEFAULT_ORG_ID.
//         Sin mapeo, ninguna interacción de Discord sirve de prueba;
//   - es de UN solo uso: claimHumanProof la reclama atómicamente para la
//     primera escritura que baja a AUTO; las siguientes van a aprobación.
//
// Las credenciales no pueden crear ni reescribir esas columnas: las filas las
// insertan solo el chat (sesión humana) y el endpoint de Discord (firma
// Ed25519), con service-role; el PATCH del agente solo toca status/response/
// error/completed_at.
//
// Sin prueba válida, `human` se ignora y la acción se clasifica como 'auto'.
// Los candados duros (HARD_APPROVAL del clasificador) no cambian: ni con
// prueba se ejecutan sin aprobación.

import { createServiceClient } from '@/lib/supabase'
import { canCommandAgents } from '@/lib/agents/chat-agents'

export const HUMAN_INTERACTION_HEADER = 'x-baw-interaction-id'

/** Ventana en la que una interacción humana abierta sirve de prueba. */
export const HUMAN_PROOF_MAX_AGE_MS = 30 * 60 * 1000

/** Tolerancia de reloj entre la BD y la función (created_at "en el futuro"). */
const CLOCK_SKEW_MS = 60 * 1000

const OPEN_STATUSES = ['received', 'processing', 'deferred']

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type HumanProof =
  | { ok: true; interactionId: string; channel: 'app' | 'discord' }
  | { ok: false; reason: string }

/**
 * DISCORD_ADMIN_USER_IDS = `<discord_user_id>:<baw_user_uuid>` separados por
 * coma o espacio. Devuelve discord_user_id → user_id de BaW. Las entradas sin
 * uuid válido se ignoran (falla cerrado).
 */
export function discordAdminUserMap(): Map<string, string> {
  const map = new Map<string, string>()
  for (const entry of (process.env.DISCORD_ADMIN_USER_IDS || '').split(/[\s,]+/)) {
    const [discordId, userId, ...rest] = entry.trim().split(':')
    if (rest.length > 0 || !discordId || !userId || !UUID_RE.test(userId)) continue
    map.set(discordId, userId.toLowerCase())
  }
  return map
}

type DB = ReturnType<typeof createServiceClient>

/** ¿Este usuario de BaW puede darle órdenes a agentes en esta org HOY? */
async function userCanCommand(db: DB, userId: string, orgId: string): Promise<boolean> {
  const [{ data: pa }, { data: membership }] = await Promise.all([
    db.from('platform_admins').select('user_id').eq('user_id', userId).maybeSingle(),
    db
      .from('org_members')
      .select('role')
      .eq('user_id', userId)
      .eq('org_id', orgId)
      .eq('is_active', true)
      .maybeSingle(),
  ])
  return canCommandAgents({
    isPlatformAdmin: !!pa,
    role: ((membership as { role?: string } | null)?.role as string) ?? null,
  })
}

interface InteractionRow {
  id: string
  org_id: string | null
  agent_id: string
  channel: string
  interaction_type: string | null
  status: string
  created_at: string
  created_by_user_id: string | null
  discord_user_id: string | null
}

/**
 * Verifica la prueba de origen humano de un request v1 ya autenticado.
 * Nunca lanza: cualquier error de lectura cuenta como "sin prueba".
 */
export async function verifyHumanTrigger(
  auth: { orgId: string; agentId: string },
  req: Request,
  now: number = Date.now()
): Promise<HumanProof> {
  // Postgres devuelve los uuid en minúsculas: se canoniza antes de consultar.
  const interactionId = (req.headers.get(HUMAN_INTERACTION_HEADER) || '').trim().toLowerCase()
  if (!interactionId) return { ok: false, reason: 'missing_interaction_id' }
  if (!UUID_RE.test(interactionId)) return { ok: false, reason: 'malformed_interaction_id' }

  try {
    const db = createServiceClient()
    const { data, error } = await db
      .from('agent_interactions')
      .select(
        'id, org_id, agent_id, channel, interaction_type, status, created_at, created_by_user_id, discord_user_id'
      )
      .eq('id', interactionId)
      .eq('org_id', auth.orgId)
      .eq('agent_id', auth.agentId)
      .in('status', OPEN_STATUSES)
      .maybeSingle()
    if (error || !data) return { ok: false, reason: 'interaction_not_found' }
    const row = data as InteractionRow

    // Revalida en memoria lo que ya filtró la query (defensa en profundidad).
    if (
      row.id !== interactionId ||
      row.org_id !== auth.orgId ||
      row.agent_id !== auth.agentId ||
      !OPEN_STATUSES.includes(row.status)
    ) {
      return { ok: false, reason: 'interaction_not_found' }
    }

    const createdAt = new Date(row.created_at).getTime()
    if (!Number.isFinite(createdAt)) return { ok: false, reason: 'interaction_stale' }
    if (createdAt > now + CLOCK_SKEW_MS || now - createdAt > HUMAN_PROOF_MAX_AGE_MS) {
      return { ok: false, reason: 'interaction_stale' }
    }

    if (row.channel === 'app') {
      if (row.interaction_type !== 'chat_message' || !row.created_by_user_id) {
        return { ok: false, reason: 'not_a_human_command' }
      }
      if (!(await userCanCommand(db, row.created_by_user_id, auth.orgId))) {
        return { ok: false, reason: 'author_cannot_command' }
      }
      return { ok: true, interactionId, channel: 'app' }
    }

    if (row.channel === 'discord') {
      if (row.interaction_type !== 'APPLICATION_COMMAND' || !row.discord_user_id) {
        return { ok: false, reason: 'not_a_human_command' }
      }
      const discordOrg = process.env.DISCORD_DEFAULT_ORG_ID || ''
      if (!discordOrg || row.org_id !== discordOrg) {
        return { ok: false, reason: 'author_cannot_command' }
      }
      const bawUserId = discordAdminUserMap().get(row.discord_user_id)
      if (!bawUserId || !(await userCanCommand(db, bawUserId, auth.orgId))) {
        return { ok: false, reason: 'author_cannot_command' }
      }
      return { ok: true, interactionId, channel: 'discord' }
    }

    return { ok: false, reason: 'not_a_human_command' }
  } catch {
    return { ok: false, reason: 'proof_lookup_failed' }
  }
}

/**
 * Reclama la prueba humana para UNA escritura (#174). Crea el agent_run de la
 * llamada con idempotency_key `human-proof:<interaction>`; el índice único
 * idx_agent_runs_idempotency (20260523232305) garantiza que solo una llamada lo
 * logre, aunque lleguen en paralelo. Devuelve el id del run, o null si la
 * prueba ya se usó o no se pudo reclamar (falla cerrado → aprobación).
 */
export async function claimHumanProof(
  auth: { orgId: string; agentId: string },
  interactionId: string,
  input: Record<string, unknown>
): Promise<string | null> {
  try {
    const db = createServiceClient()
    const { data, error } = await db
      .from('agent_runs')
      .insert({
        org_id: auth.orgId,
        agent_id: auth.agentId,
        triggered_by: 'agent',
        status: 'running',
        idempotency_key: `human-proof:${interactionId}`,
        input: input as object,
      })
      .select('id')
      .single()
    if (error || !data) return null
    return (data as { id: string }).id
  } catch {
    return null
  }
}
