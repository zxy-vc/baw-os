// BaW OS — Actualización de reservas de los endpoints legacy (BAW-2, issue #72)
//
// La comparten PATCH /api/reservations y PATCH /api/reservations/[id] (un
// route.ts de Next no puede exportar helpers). La columna de org de
// `reservations` es `organization_id`, no `org_id`.
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { pickAllowedFields, readError, type JsonObject } from '@/lib/integration-auth'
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
 *  - Todas las lecturas van ANTES del update (ver `prepareEmbeds`).
 */
export async function updateReservationInOrg(orgId: string, id: string, updates: JsonObject) {
  const picked = pickAllowedFields(updates, RESERVATION_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values
  if (Object.keys(values).length === 0) return apiError('No valid fields to update')

  const supabase = createServiceClient()

  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  try {
    const { data: existing, error: readErr } = await supabase
      .from('reservations')
      .select('id, unit_id')
      .eq('id', id)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (readErr) throw new Error(readErr.message)
    if (!existing) return apiError('Reservation not found', 404)

    const changesUnit = Object.prototype.hasOwnProperty.call(values, 'unit_id')
    const unitId = (changesUnit ? values.unit_id : existing.unit_id) as string | null | undefined
    const foreign = await findForeignRef(supabase, orgId, [{ table: 'units', id: unitId, field: 'unit_id' }], {
      throwOnError: true,
    })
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

  const { data, error } = await supabase
    .from('reservations')
    .update({ ...values, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('organization_id', orgId)
    .select('*')
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Reservation not found', 404)
  return apiOk(withChildren(data))
}
