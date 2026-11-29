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
// `checkBlockers` se conserva solo como lectura informativa (qué registros
// cuelgan de la entidad).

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

export interface Blocker {
  key: string
  label: string // legible para el usuario (ej. "2 contratos")
  count: number
  hardFloor: boolean // true = ni siquiera force-delete puede pasarlo (pagos)
}

export interface DeletePreflight {
  canDelete: boolean // sin bloqueadores → eliminar directo
  canForce: boolean // hay bloqueadores pero ninguno es piso duro → force posible
  blockers: Blocker[]
}

// ── helpers de conteo ────────────────────────────────────────────────────────

async function countWhere(db: DB, table: string, col: string, val: string): Promise<number> {
  const { count } = await db.from(table).select('id', { count: 'exact', head: true }).eq(col, val)
  return count ?? 0
}

async function contractIdsForUnit(db: DB, unitId: string): Promise<string[]> {
  const { data } = await db.from('contracts').select('id').eq('unit_id', unitId)
  return (data || []).map((r: { id: string }) => r.id)
}

async function contractIdsForOccupant(db: DB, occupantId: string): Promise<string[]> {
  const { data } = await db.from('contracts').select('id').eq('occupant_id', occupantId)
  return (data || []).map((r: { id: string }) => r.id)
}

async function countPaymentsForContracts(db: DB, contractIds: string[]): Promise<number> {
  if (contractIds.length === 0) return 0
  const { count } = await db
    .from('payments')
    .select('id', { count: 'exact', head: true })
    .in('contract_id', contractIds)
  return count ?? 0
}

function plural(n: number, singular: string, plural_: string): string {
  return `${n} ${n === 1 ? singular : plural_}`
}

// ── preflight: qué bloquea el borrado ────────────────────────────────────────

export async function checkBlockers(
  db: DB,
  entity: LifecycleEntity,
  id: string
): Promise<DeletePreflight> {
  const blockers: Blocker[] = []

  if (entity === 'building') {
    const units = await countWhere(db, 'units', 'building_id', id)
    if (units > 0) blockers.push({ key: 'units', label: plural(units, 'unidad', 'unidades'), count: units, hardFloor: false })
  } else if (entity === 'unit') {
    const [contracts, reservations, incidents] = await Promise.all([
      countWhere(db, 'contracts', 'unit_id', id),
      countWhere(db, 'reservations', 'unit_id', id),
      countWhere(db, 'incidents', 'unit_id', id),
    ])
    const contractIds = await contractIdsForUnit(db, id)
    const payments = await countPaymentsForContracts(db, contractIds)
    if (payments > 0) blockers.push({ key: 'payments', label: plural(payments, 'pago', 'pagos'), count: payments, hardFloor: true })
    if (contracts > 0) blockers.push({ key: 'contracts', label: plural(contracts, 'contrato', 'contratos'), count: contracts, hardFloor: false })
    if (reservations > 0) blockers.push({ key: 'reservations', label: plural(reservations, 'reserva', 'reservas'), count: reservations, hardFloor: false })
    if (incidents > 0) blockers.push({ key: 'incidents', label: plural(incidents, 'incidencia', 'incidencias'), count: incidents, hardFloor: false })
  } else if (entity === 'contract') {
    const payments = await countPaymentsForContracts(db, [id])
    if (payments > 0) blockers.push({ key: 'payments', label: plural(payments, 'pago', 'pagos'), count: payments, hardFloor: true })
  } else if (entity === 'occupant') {
    const [contracts, reservations, incidents] = await Promise.all([
      countWhere(db, 'contracts', 'occupant_id', id),
      countWhere(db, 'reservations', 'guest_id', id),
      countWhere(db, 'incidents', 'reported_by', id),
    ])
    const contractIds = await contractIdsForOccupant(db, id)
    const payments = await countPaymentsForContracts(db, contractIds)
    if (payments > 0) blockers.push({ key: 'payments', label: plural(payments, 'pago', 'pagos'), count: payments, hardFloor: true })
    if (contracts > 0) blockers.push({ key: 'contracts', label: plural(contracts, 'contrato', 'contratos'), count: contracts, hardFloor: false })
    if (reservations > 0) blockers.push({ key: 'reservations', label: plural(reservations, 'reserva', 'reservas'), count: reservations, hardFloor: false })
    if (incidents > 0) blockers.push({ key: 'incidents', label: plural(incidents, 'incidencia', 'incidencias'), count: incidents, hardFloor: false })
  }

  const hasHardFloor = blockers.some((b) => b.hardFloor)
  return {
    canDelete: blockers.length === 0,
    canForce: blockers.length > 0 && !hasHardFloor,
    blockers,
  }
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
  // una unidad de otra org colgada de este edificio por FK no se toca).
  if (entity === 'building') {
    await db
      .from('units')
      .update({ archived_at: now })
      .eq('building_id', id)
      .eq('org_id', orgId)
      .is('archived_at', null)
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
    await db.from('units').update({ archived_at: null }).eq('building_id', id).eq('org_id', orgId)
  }
}
