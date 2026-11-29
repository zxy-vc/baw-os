import { v1ResourceWrite } from '@/lib/agents/v1/resource-write'
import { cancelReservation } from '@/lib/agents/v1/reservation-writes'

export const PATCH = v1ResourceWrite({
  scopes: ['reservations:write'],
  method: 'PATCH',
  endpoint: '/v1/reservations/[id]',
  actions: { 'reservation.cancel': cancelReservation },
})
