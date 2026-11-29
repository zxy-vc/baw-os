// BaW OS — Scopes que se pueden emitir a credenciales de agentes (BAW-26).
//
// Módulo puro (sin imports de servidor): lo usan la ruta de emisión
// (/api/admin/agents/[id]/credentials) y la UI de credenciales, para que ambas
// partan de la misma lista. Todo lo que no esté aquí se rechaza en el servidor
// — en particular `approvals:resolve` (las aprobaciones las resuelve solo Fran)
// y el comodín `*`. Es la misma lista que la UI ya ofrecía; antes la API
// aceptaba cualquier string.

export const ISSUABLE_SCOPES = [
  'units:read',
  'units:write',
  'reservations:read',
  'reservations:write',
  'payments:read',
  'payments:write',
  'payments:trigger',
  'contracts:read',
  'contracts:write',
  'occupants:read',
  'occupants:write',
  'incidents:read',
  'incidents:write',
  'tasks:read',
  'tasks:write',
  'agents:run',
  'runs:read',
  'insights:read',
  'messages:send',
  'messages:read',
  'approvals:read',
  'agents:read',
  'interactions:read',
  'interactions:write',
  'lifecycle:archive',
] as const

/** Scopes que no están en ISSUABLE_SCOPES (p.ej. `approvals:resolve`, `*`). */
export function unknownScopes(scopes: readonly string[]): string[] {
  const allowed = new Set<string>(ISSUABLE_SCOPES)
  return scopes.filter((s) => !allowed.has(s))
}


/**
 * Scopes que una credencial de agente NUNCA puede tener (#175): el comodín `*`
 * (lo daría todo, incluida la resolución de aprobaciones) y `approvals:resolve`
 * (resolver aprobaciones es de Fran; los humanos lo hacen por
 * /api/admin/approvals con su sesión). La emisión ya los rechazaba (BAW-26);
 * ahora la autenticación rechaza la credencial entera si los trae (filas
 * viejas o escritas directo en la BD), y la migración 20261129010000 los
 * prohíbe con un CHECK sobre agent_credentials.scopes.
 */
export const FORBIDDEN_AGENT_SCOPES = ['*', 'approvals:resolve'] as const

/**
 * Lo que invalida los scopes de una credencial (vacío = nada): los scopes
 * prohibidos, y cualquier elemento que no sea un string plano (p.ej. un arreglo
 * multidimensional escrito directo en la BD). Falla cerrado.
 */
export function forbiddenAgentScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) return ['<scopes no es una lista>']
  const forbidden = new Set<string>(FORBIDDEN_AGENT_SCOPES)
  const bad: string[] = []
  for (const s of scopes) {
    if (typeof s !== 'string') bad.push(`<no plano: ${JSON.stringify(s)}>`)
    else if (forbidden.has(s)) bad.push(s)
  }
  return bad
}
