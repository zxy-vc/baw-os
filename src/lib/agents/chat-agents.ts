// BaW OS — Chat in-app: quién puede chatear y con qué agentes (BAW-26).
// Se LISTAN los agentes con credencial activa en la org, pero solo es CHATEABLE
// el que puede recoger mensajes: una credencial activa con `interactions:read`
// (la que exige GET /v1/interactions). Un agente solo-MCP (p.ej. grok-bot) se
// lista deshabilitado: nadie recogería sus mensajes (#179).
// Tener credencial con el scope NO significa que el conector esté encendido.

import type { createServiceClient } from '@/lib/supabase'
import { ORG_ADMIN_ROLES } from '@/lib/admin-auth'

/**
 * Quién puede DARLE ÓRDENES a un agente por chat. El conector relaya el chat
 * como instrucción humana (`x-baw-trigger: human` + `x-baw-interaction-id`),
 * así que lo reversible se ejecuta sin aprobación con los scopes del agente
 * (pagos, contratos, inquilinos…). Si cualquier miembro pudiera escribir, un
 * pm_viewer o un client escalaría privilegios a través del agente. Por eso:
 * solo owners/admins de la org y platform admin. El resto de los miembros puede
 * leer el historial. La misma regla la revalida el servidor al aceptar la
 * prueba humana de una escritura v1 (src/lib/agents/v1/human-proof.ts, #174).
 */
export function canCommandAgents(caller: { isPlatformAdmin: boolean; role: string | null }): boolean {
  return caller.isPlatformAdmin || (!!caller.role && ORG_ADMIN_ROLES.includes(caller.role))
}

export const COMMAND_FORBIDDEN_MESSAGE =
  'Solo owners y admins de la organización pueden pedirle cosas a los agentes.'

/** Scope que permite al agente recoger los mensajes del chat (GET /v1/interactions). */
export const CHAT_SCOPE = 'interactions:read'

/** Texto para agentes con credencial pero sin forma de recoger mensajes. */
export const MCP_ONLY_MESSAGE = 'Solo opera desde su propia app (MCP). Háblale ahí.'

/** Texto para un agente cuya credencial con `interactions:read` ya venció. */
export const EXPIRED_CREDENTIAL_MESSAGE = 'La credencial de ese agente venció. Emite una nueva en /agents.'

/** Texto para un agente sin ninguna credencial activa en la org. */
export const NO_CREDENTIAL_MESSAGE = 'Ese agente ya no tiene una credencial activa en esta organización.'

export interface AgentLite {
  id: string
  display_name: string
  full_name: string
  role_label: string | null
  domain: string | null
  /** true si tiene una credencial activa con `interactions:read` en esta org. */
  chateable: boolean
  /** Motivo por el que no se puede chatear (null si es chateable). */
  chat_unavailable_reason: string | null
}

interface CredentialRow {
  agent_id: string
  scopes: string[] | null
  expires_at: string | null
}

/**
 * ¿Esta credencial permite recoger mensajes? Mismo criterio que
 * authenticateAgentRequest: scope exacto o comodín '*', y no vencida.
 */
function hasChatScope(cred: CredentialRow): boolean {
  const scopes = cred.scopes || []
  return scopes.includes(CHAT_SCOPE) || scopes.includes('*')
}

function isExpired(cred: CredentialRow, now: number): boolean {
  return !!cred.expires_at && now > new Date(cred.expires_at).getTime()
}

type DB = ReturnType<typeof createServiceClient>

/**
 * Agentes con credencial activa en la org (solo de ESA org), cada uno marcado
 * como chateable o no según tenga alguna credencial activa con `interactions:read`.
 */
export async function connectedAgents(db: DB, orgId: string): Promise<AgentLite[]> {
  const { data: creds } = await db
    .from('agent_credentials')
    .select('agent_id, scopes, expires_at')
    .eq('org_id', orgId)
    .eq('status', 'active')
  const rows = (creds || []) as CredentialRow[]
  const ids = Array.from(new Set(rows.map((c) => c.agent_id)))
  if (ids.length === 0) return []
  const now = Date.now()
  const chateableIds = new Set(rows.filter((c) => hasChatScope(c) && !isExpired(c, now)).map((c) => c.agent_id))
  // Tenía el scope pero solo en credenciales vencidas (por fecha o ya marcadas
  // 'expired'): no es «solo MCP», se venció. La consulta de 'expired' es aparte y
  // solo sirve para explicar el motivo: no lista ni habilita a nadie, así que un
  // tope de filas ahí no puede esconder credenciales activas.
  const expiredIds = new Set(rows.filter((c) => hasChatScope(c) && isExpired(c, now)).map((c) => c.agent_id))
  const needReason = ids.filter((id) => !chateableIds.has(id) && !expiredIds.has(id))
  if (needReason.length > 0) {
    const { data: dead } = await db
      .from('agent_credentials')
      .select('agent_id, scopes, expires_at')
      .eq('org_id', orgId)
      .eq('status', 'expired')
      .in('agent_id', needReason)
    for (const c of (dead || []) as CredentialRow[]) if (hasChatScope(c)) expiredIds.add(c.agent_id)
  }
  const { data: agents } = await db
    .from('agents')
    .select('id, display_name, full_name, role_label, domain')
    .in('id', ids)
  return ((agents || []) as Omit<AgentLite, 'chateable' | 'chat_unavailable_reason'>[]).map((a) => {
    const chateable = chateableIds.has(a.id)
    const reason = chateable ? null : expiredIds.has(a.id) ? EXPIRED_CREDENTIAL_MESSAGE : MCP_ONLY_MESSAGE
    return { ...a, chateable, chat_unavailable_reason: reason }
  })
}
