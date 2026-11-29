// BaW OS — Motor de ciclo de vida (Archivar / Restaurar)
//
// Modelo (decisión de Fran):
//   - Archivar  → reversible, conserva todo. Marca `archived_at`. Acción principal.
//   - Restaurar → deshace el archivado.
//
// BAW-2 (#169): el borrado físico (`delete` / `force_delete`) está DESHABILITADO
// y su código se quitó de este módulo. Las FKs son por id (no por (org_id, id)),
// así que borrar una fila propia podía borrar o modificar filas de otra org por
// cascada (también transitiva y en carrera con inserciones concurrentes). No
// vuelve sin una migración que lo haga atómico (FKs compuestas o RPC
// transaccional) y acuerdo con Fran.
//
// BAW-2 (#177): archivar y restaurar exigen la org del caller y filtran por
// ella en CADA escritura; este módulo nunca escribe por id a secas.
//
// El preflight del borrado (`checkBlockers`, GET /api/lifecycle) también se
// quitó: contaba dependientes por FK sin filtro de org (revelaba actividad de
// otras orgs) y anunciaba `canDelete` / `canForce` para un borrado que el
// servidor ya no ejecuta.

import type { SupabaseClient } from '@supabase/supabase-js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

export type LifecycleEntity = 'building' | 'unit' | 'contract' | 'occupant'

export const ENTITY_TABLE: Record<LifecycleEntity, string> = {
  building: 'buildings',
  unit: 'units',
  contract: 'contracts',
  occupant: 'occupants',
}

export const ENTITY_LABEL: Record<LifecycleEntity, string> = {
  building: 'edificio',
  unit: 'unidad',
  contract: 'contrato',
  occupant: 'inquilino',
}

// ── pertenencia a la org ─────────────────────────────────────────────────────

/** La entidad no existe en la org indicada (o no existe en absoluto). */
export class LifecycleNotFoundError extends Error {
  constructor(entity: LifecycleEntity) {
    super(`${ENTITY_LABEL[entity]} no encontrado en esta organización`)
    this.name = 'LifecycleNotFoundError'
  }
}

/**
 * true si la entidad existe Y es de `orgId`. Es el chequeo único que usan la
 * API de la UI, el handler v1 y el dispatcher de aprobaciones: una entidad de
 * otra org se trata igual que una inexistente (no se revela que existe).
 */
export async function entityBelongsToOrg(
  db: DB,
  entity: LifecycleEntity,
  id: string,
  orgId: string
): Promise<boolean> {
  if (!orgId) return false
  const { data, error } = await db
    .from(ENTITY_TABLE[entity])
    .select('id')
    .eq('id', id)
    .eq('org_id', orgId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return !!data
}

// ── archivar / restaurar ─────────────────────────────────────────────────────

// Escribe `archived_at` en la entidad SOLO dentro de `orgId`. Si el filtro no
// alcanza ninguna fila (id de otra org, o inexistente) lanza y no toca nada más.
async function setArchivedAt(
  db: DB,
  entity: LifecycleEntity,
  id: string,
  orgId: string,
  archivedAt: string | null
): Promise<void> {
  if (!orgId) throw new LifecycleNotFoundError(entity)
  const { data, error } = await db
    .from(ENTITY_TABLE[entity])
    .update({ archived_at: archivedAt })
    .eq('id', id)
    .eq('org_id', orgId)
    .select('id')
  if (error) throw new Error(error.message)
  if (!data || data.length === 0) throw new LifecycleNotFoundError(entity)
}

export async function archiveEntity(
  db: DB,
  entity: LifecycleEntity,
  id: string,
  orgId: string
): Promise<void> {
  const now = new Date().toISOString()
  await setArchivedAt(db, entity, id, orgId, now)
  // Archivar un edificio archiva en cascada sus unidades (solo las de la org:
  // una unidad de otra org colgada de este edificio por FK no se toca). Las ya
  // archivadas conservan su fecha.
  if (entity === 'building') {
    const { error } = await db
      .from('units')
      .update({ archived_at: now })
      .eq('building_id', id)
      .eq('org_id', orgId)
      .is('archived_at', null)
    if (error) throw cascadeError('archivó', error.message)
  }
}

export async function restoreEntity(
  db: DB,
  entity: LifecycleEntity,
  id: string,
  orgId: string
): Promise<void> {
  await setArchivedAt(db, entity, id, orgId, null)
  if (entity === 'building') {
    const { error } = await db
      .from('units')
      .update({ archived_at: null })
      .eq('building_id', id)
      .eq('org_id', orgId)
    if (error) throw cascadeError('restauró', error.message)
  }
}

// Las dos escrituras (edificio, luego unidades) no son una transacción: si la
// segunda falla, el edificio ya cambió. El error se propaga para que la UI y el
// dispatcher NO reporten éxito; reintentar la misma acción completa la cascada.
function cascadeError(verb: string, detail: string): Error {
  return new Error(`El edificio se ${verb}, pero sus unidades no: ${detail}. Reintenta la acción.`)
}
