// BaW OS — Reservations API (Booking Engine)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request
// (antes: `getOrgId()`, la org cacheada en el proceso). OJO: la columna de org
// de `reservations` es `organization_id`, no `org_id` (migración
// 20260329010000_reservations.sql). La unidad se lee dentro de la org (sin
// embed) y `unit_id` debe ser de la org. El PATCH usa lista blanca de campos.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller, rejectForeignRefs, readError } from '@/lib/integration-auth'
import { attachInOrg, prepareEmbeds } from '@/lib/org-scoped-embed'
import { RESERVATION_UNIT_EMBED as UNIT_EMBED, updateReservationInOrg } from '@/lib/legacy-reservations'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  let query = supabase
    .from('reservations')
    .select('*')
    .eq('organization_id', orgId)
    .order('check_in')

  const unitId = searchParams.get('unit_id')
  if (unitId) query = query.eq('unit_id', unitId)

  const status = searchParams.get('status')
  if (status) query = query.eq('status', status)

  const from = searchParams.get('from')
  if (from) query = query.gte('check_in', from)

  const to = searchParams.get('to')
  if (to) query = query.lte('check_out', to)

  const { data, error } = await query

  if (error) return apiError(error.message, 500)
  try {
    return apiOk(await attachInOrg(supabase, orgId, data || [], UNIT_EMBED))
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Error', 500)
  }
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId, body } = caller

  const { unit_id, guest_name, check_in, check_out, mode, price_per_night, total_price } = body
  if (!unit_id || !guest_name || !check_in || !check_out || !mode || !price_per_night || !total_price) {
    return apiError('unit_id, guest_name, check_in, check_out, mode, price_per_night, and total_price are required')
  }

  const supabase = createServiceClient()
  const rejected = await rejectForeignRefs(supabase, orgId, [{ table: 'units', id: unit_id as string, field: 'unit_id' }])
  if (rejected) return rejected

  // La unidad se lee ANTES de insertar (ver prepareEmbeds).
  let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
  try {
    withChildren = await prepareEmbeds(supabase, orgId, { unit_id }, UNIT_EMBED)
  } catch (e) {
    return readError(e)
  }

  const { data, error } = await supabase
    .from('reservations')
    .insert({
      organization_id: orgId,
      unit_id,
      guest_name,
      guest_phone: body.guest_phone || null,
      guest_email: body.guest_email || null,
      check_in,
      check_out,
      mode,
      rooms_count: body.rooms_count || 1,
      beds_count: body.beds_count || 1,
      guests_count: body.guests_count || 1,
      price_per_night,
      total_price,
      status: body.status || 'confirmed',
      payment_status: body.payment_status || 'pending',
      amount_paid: body.amount_paid || 0,
      notes: body.notes || null,
    })
    .select('*')
    .single()

  if (error) return apiError(error.message, 500)
  return apiOk(withChildren(data))
}

export async function PATCH(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response

  const { id, ...updates } = caller.body
  if (typeof id !== 'string' || !id) return apiError('id is required')

  return updateReservationInOrg(caller.orgId, id, updates)
}
