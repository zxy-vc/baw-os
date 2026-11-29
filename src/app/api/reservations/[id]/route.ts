// BaW OS — Single Reservation API (Booking Engine)
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request.
// Una reserva de otra org responde 404. Lista blanca de campos (antes
// `update({ ...body })`).
import { NextRequest } from 'next/server'
import { requireIntegrationCaller } from '@/lib/integration-auth'
import { updateReservationInOrg } from '@/lib/legacy-reservations'

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response

  // El id va en la ruta; uno en el body nunca lo cambia (se descarta, como antes).
  const { id: _ignored, ...updates } = caller.body
  void _ignored
  return updateReservationInOrg(caller.orgId, params.id, updates)
}
