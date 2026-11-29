import { z } from 'zod'
import { v1Read } from '@/lib/agents/v1/handler'
import { v1Error, v1Ok } from '@/lib/agents/v1/responses'
import { getUnitAvailability } from '@/lib/agents/v1/unit-availability'
import { createServiceClient } from '@/lib/supabase'

const date = z.string().date().refine((value) => !value.startsWith('0000-'))
const query = z.object({
  id: z.string().uuid(),
  from: date,
  to: date,
}).refine(({ from, to }) => from < to)

export const GET = v1Read({
  scopes: ['units:read'],
  actionType: 'unit.read',
  handler: async ({ auth, req }) => {
    const { pathname, searchParams } = req.nextUrl
    const parsed = query.safeParse({
      id: pathname.match(/\/v1\/units\/([^/]+)\/availability\/?$/)?.[1],
      from: searchParams.get('from'),
      to: searchParams.get('to'),
    })
    if (!parsed.success) {
      return v1Error('invalid_range', 'Se requiere una unidad y fechas YYYY-MM-DD con from < to')
    }
    const { id, from, to } = parsed.data
    const availability = await getUnitAvailability(createServiceClient(), auth.orgId, id, from, to)
    return availability ? v1Ok(availability) : v1Error('not_found', 'Unidad no encontrada', 404)
  },
})
