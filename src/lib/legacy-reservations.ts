// BaW OS — Actualización de reservas de los endpoints legacy (BAW-2, issue #72)
//
// La comparten PATCH /api/reservations y PATCH /api/reservations/[id] (un
// route.ts de Next no puede exportar helpers). La columna de org de
// `reservations` es `organization_id`, no `org_id`.
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import {
  pickAllowedFields,
  readError,
  refError,
  malformedRefField,
  invalidRefFormat,
  type JsonObject,
} from '@/lib/integration-auth'
import { prepareEmbeds, type OrgEmbed } from '@/lib/org-scoped-embed'
import { findForeignRef } from '@/lib/agents/v1/org-refs'
import { RESERVATION_FIELDS } from '@/lib/legacy-fields'

export const RESERVATION_UNIT_EMBED: OrgEmbed[] = [{ as: 'unit', fk: 'unit_id', table: 'units' }]

/**
 * Campos que dicen cuánto se pagó. En una reserva confirmada por el checkout de
 * Stripe los escribe `fn_promote_paid_reservation` (migración
 * 20261014010000_public_booking_payment_integrity.sql) con lo que Stripe cobró;
 * esta ruta no los puede cambiar (#195).
 *
 * La marca es la columna `stripe_checkout_session_id`. Límite: las reservas
 * anteriores a esa migración que solo llevan la sesión en `notes` no tienen la
 * columna poblada y esta regla no las reconoce.
 */
const STRIPE_RECONCILED_FIELDS = ['payment_status', 'amount_paid'] as const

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
 *  - Una reserva confirmada por Stripe (columna `stripe_checkout_session_id` no nula)
 *    no admite cambios en `payment_status` ni `amount_paid` (409): lo que BaW OS
 *    dice que se pagó es lo que Stripe cobró. La captura manual sigue disponible
 *    en las reservas sin checkout, y el resto de los campos se edita igual.
 */
export async function updateReservationInOrg(orgId: string, id: string, updates: JsonObject) {
  const picked = pickAllowedFields(updates, RESERVATION_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values
  if (Object.keys(values).length === 0) return apiError('No valid fields to update')

  const supabase = createServiceClient()
  const paymentFields = STRIPE_RECONCILED_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(values, f))

  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  let observedUnitId: string | null
  try {
    const { data: existing, error: readErr } = await supabase
      .from('reservations')
      .select('id, unit_id, stripe_checkout_session_id')
      .eq('id', id)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (readErr) throw new Error(readErr.message)
    if (!existing) return apiError('Reservation not found', 404)
    observedUnitId = (existing.unit_id as string | null) ?? null

    // Cualquier marca no nula cuenta, también una cadena vacía: el update de
    // abajo exige IS NULL, así que no hay un tercer estado.
    const hasCheckout = existing.stripe_checkout_session_id !== null && existing.stripe_checkout_session_id !== undefined
    if (hasCheckout && paymentFields.length > 0) {
      return apiError(
        `Reserva confirmada por Stripe: ${paymentFields.join(', ')} no se puede editar por esta ruta. Lo pagado es lo que Stripe cobró.`,
        409,
      )
    }

    const changesUnit = Object.prototype.hasOwnProperty.call(values, 'unit_id')
    const unitId = (changesUnit ? values.unit_id : existing.unit_id) as string | null | undefined
    if (malformedRefField([{ table: 'units', id: unitId, field: 'unit_id' }])) return invalidRefFormat('unit_id')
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
  // Si se tocan los campos de pago, el update exige además que la reserva SIGA
  // sin checkout de Stripe: la regla de arriba no depende solo de la lectura.
  if (paymentFields.length > 0) update = update.is('stripe_checkout_session_id', null)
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
