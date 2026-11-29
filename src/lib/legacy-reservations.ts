// BaW OS — Actualización de reservas de los endpoints legacy (BAW-2, issue #72)
//
// La comparten PATCH /api/reservations y PATCH /api/reservations/[id] (un
// route.ts de Next no puede exportar helpers). La columna de org de
// `reservations` es `organization_id`, no `org_id`.
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { pickAllowedFields, type JsonObject } from '@/lib/integration-auth'
import { attachInOrg, type OrgEmbed } from '@/lib/org-scoped-embed'
import { findForeignRef } from '@/lib/agents/v1/org-refs'
import { RESERVATION_FIELDS } from '@/lib/legacy-fields'

export const RESERVATION_UNIT_EMBED: OrgEmbed[] = [{ as: 'unit', fk: 'unit_id', table: 'units' }]

/**
 * Actualiza una reserva SOLO dentro de `orgId`, con lista blanca de campos. Una
 * reserva de otra org responde 404; `unit_id` debe ser de la org.
 */
export async function updateReservationInOrg(orgId: string, id: string, updates: JsonObject) {
  const picked = pickAllowedFields(updates, RESERVATION_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values
  if (Object.keys(values).length === 0) return apiError('No valid fields to update')

  const supabase = createServiceClient()
  const foreign = await findForeignRef(supabase, orgId, [
    { table: 'units', id: values.unit_id as string | undefined, field: 'unit_id' },
  ])
  if (foreign) return apiError('Unit not found', 404)

  const { data, error } = await supabase
    .from('reservations')
    .update({ ...values, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('organization_id', orgId)
    .select('*')
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Reservation not found', 404)
  try {
    const [reservation] = await attachInOrg(supabase, orgId, [data], RESERVATION_UNIT_EMBED)
    return apiOk(reservation)
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}
