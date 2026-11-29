import { z } from 'zod'
import { findForeignRef } from './org-refs'
import {
  defineResourceAction, readResource, ResourceError, updatedResource, updateResource,
  type ResourceContext,
} from './resource-write'
import { getUnitAvailability } from './unit-availability'

const uuid = z.string().uuid()

const createSchema = z.object({
  unit_id: uuid,
  occupant_id: uuid.optional(),
  guest_name: z.string().trim().min(1).max(200),
  guest_email: z.string().email().max(254).optional(),
  guest_phone: z.string().trim().min(1).max(40).optional(),
  check_in: z.string().date(),
  check_out: z.string().date(),
  mode: z.enum(['full', 'room', 'bed']).optional(),
  rooms_count: z.number().int().positive().max(1000).optional(),
  beds_count: z.number().int().positive().max(1000).optional(),
  guests_count: z.number().int().positive().max(1000).optional(),
  price_per_night: z.number().finite().nonnegative(),
  total_price: z.number().finite().nonnegative(),
  notes: z.string().max(4000).optional(),
}).strict().refine((b) => b.check_in < b.check_out, 'check_out debe ser posterior a check_in')

async function alreadyCreated(ctx: ResourceContext, id: string) {
  const { data, error } = await ctx.db.from('reservations').select('id')
    .eq('organization_id', ctx.orgId).eq('created_by_agent_id', ctx.agentId).eq('id', id).maybeSingle()
  if (error) throw new ResourceError('query_error', 'No se pudo consultar la reservación', 500)
  return !!data
}

export const createReservation = defineResourceAction(createSchema, async (ctx, body) => {
  // El mismo grant reintentado reutiliza el id de la aprobación como PK.
  const id = ctx.approvalId ?? crypto.randomUUID()
  if (ctx.approvalId && await alreadyCreated(ctx, id)) return async () => ({ id })

  const availability = await getUnitAvailability(ctx.db, ctx.orgId, body.unit_id, body.check_in, body.check_out)
  if (!availability) throw new ResourceError('not_found', 'Unidad no encontrada', 404)
  if (!availability.available) throw new ResourceError('unavailable', 'La unidad no está disponible en ese rango', 409)

  if (await findForeignRef(ctx.db, ctx.orgId, [{ table: 'occupants', id: body.occupant_id, field: 'occupant_id' }])) {
    throw new ResourceError('not_found', 'Contacto no encontrado en esta organización', 404)
  }

  // Los holds de checkout viven en una tabla sin org_id. La consulta usa
  // exclusivamente el id de la unidad que getUnitAvailability ya verificó.
  const { data: hold, error: holdError } = await ctx.db.from('reservation_holds').select('id')
    .eq('unit_id', body.unit_id).gt('expires_at', new Date().toISOString())
    .lt('from_date', body.check_out).gt('to_date', body.check_in).limit(1).maybeSingle()
  if (holdError) throw new ResourceError('query_error', 'No se pudo verificar el apartado de checkout', 500)
  if (hold) throw new ResourceError('unavailable', 'La unidad tiene un apartado de checkout en ese rango', 409)

  return async () => {
    const { data, error } = await ctx.db.from('reservations').insert({
      ...body,
      id,
      organization_id: ctx.orgId,
      created_by_agent_id: ctx.agentId,
      mode: body.mode ?? 'full',
      status: 'confirmed',
      payment_status: 'pending',
      amount_paid: 0,
    }).select('id').single()
    if (error?.code === '23505' && ctx.approvalId && await alreadyCreated(ctx, id)) return { id }
    if (error?.code === '23P01') {
      throw new ResourceError('unavailable', 'La unidad dejó de estar disponible en ese rango', 409)
    }
    if (error || !data) throw new ResourceError('insert_error', 'No se pudo crear la reservación', 500)
    return { id: data.id as string }
  }
}, { requireApproval: true })

export const cancelReservation = defineResourceAction(z.object({ id: uuid }).strict(), async (ctx, { id }) => {
  const { status } = await readResource(ctx, 'reservations', id, 'status')
  if (status === 'cancelled') return async () => ({ id })
  if (status !== 'tentative' && status !== 'confirmed') {
    throw new ResourceError('invalid_state', 'Solo se puede cancelar una reservación tentativa o confirmada', 409)
  }
  return async () => {
    const query = updateResource(ctx, 'reservations', id, {
      status: 'cancelled',
      updated_at: new Date().toISOString(),
    }).eq('status', status)
    return updatedResource(query, { conflict: true })
  }
}, { requireApproval: true })
