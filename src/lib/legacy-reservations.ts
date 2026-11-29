// BaW OS — Actualización de reservas de los endpoints legacy (BAW-2, issue #72)
//
// La comparten PATCH /api/reservations y PATCH /api/reservations/[id] (un
// route.ts de Next no puede exportar helpers). La columna de org de
// `reservations` es `organization_id`, no `org_id`.
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { pickAllowedFields, readError, refError, type JsonObject } from '@/lib/integration-auth'
import { prepareEmbeds, type OrgEmbed } from '@/lib/org-scoped-embed'
import { findForeignRef } from '@/lib/agents/v1/org-refs'
import { RESERVATION_FIELDS } from '@/lib/legacy-fields'

export const RESERVATION_UNIT_EMBED: OrgEmbed[] = [{ as: 'unit', fk: 'unit_id', table: 'units' }]

/**
 * Actualiza una reserva SOLO dentro de `orgId`, con lista blanca de campos.
 *
 *  - Una reserva de otra org responde 404.
 *  - La unidad EFECTIVA (la del body, o la que ya tenía la reserva) debe ser de
 *    la org. Una reserva histórica que apunta a una unidad ajena no se puede
 *    editar sin corregir antes `unit_id`: cambiar sus fechas o su estado
 *    movería la disponibilidad de la unidad de otra org.
 *  - Todas las lecturas van ANTES del update (ver `prepareEmbeds`), y el update
 *    se condiciona a la unidad observada: una edición concurrente que cambie la
 *    unidad hace que no se escriba nada (409).
 */
export async function updateReservationInOrg(orgId: string, id: string, updates: JsonObject) {
  const picked = pickAllowedFields(updates, RESERVATION_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values
  if (Object.keys(values).length === 0) return apiError('No valid fields to update')

  const supabase = createServiceClient()

  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  let observedUnitId: string | null
  try {
    const { data: existing, error: readErr } = await supabase
      .from('reservations')
      .select('id, unit_id')
      .eq('id', id)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (readErr) throw new Error(readErr.message)
    if (!existing) return apiError('Reservation not found', 404)
    observedUnitId = (existing.unit_id as string | null) ?? null

    const changesUnit = Object.prototype.hasOwnProperty.call(values, 'unit_id')
    const unitId = (changesUnit ? values.unit_id : existing.unit_id) as string | null | undefined
    let foreign: string | null
    try {
      foreign = await findForeignRef(supabase, orgId, [{ table: 'units', id: unitId, field: 'unit_id' }], {
        throwOnError: true,
      })
    } catch (e) {
      return refError(e)
    }
    if (foreign) {
      return changesUnit
        ? apiError('Unit not found', 404)
        : apiError(
            'La reserva apunta a una unidad que no es de esta organización. Manda unit_id con una unidad propia para corregirla.',
            409,
          )
    }
    withChildren = await prepareEmbeds(supabase, orgId, { unit_id: unitId }, RESERVATION_UNIT_EMBED)
  } catch (e) {
    return readError(e)
  }

  // El update se condiciona a la unidad que se LEYÓ y validó arriba. Si otro
  // escritor cambió la unidad de la reserva entre la lectura y este update, no
  // se escribe nada y se responde 409 (en vez de actualizar una reserva cuya
  // unidad ya no es la que se validó).
  let update = supabase
    .from('reservations')
    .update({ ...values, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('organization_id', orgId)
  update = observedUnitId ? update.eq('unit_id', observedUnitId) : update.is('unit_id', null)
  const { data, error } = await update.select('*').maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) {
    // No se escribió nada: o la reserva ya no existe, o su unidad cambió.
    const { data: still, error: stillErr } = await supabase
      .from('reservations')
      .select('id')
      .eq('id', id)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (stillErr) return readError(new Error(stillErr.message))
    return still
      ? apiError('La reserva cambió mientras se editaba; no se guardó nada. Vuelve a leerla y reintenta.', 409)
      : apiError('Reservation not found', 404)
  }
  return apiOk(withChildren(data))
}
