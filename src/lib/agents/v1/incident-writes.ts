import { z } from 'zod'
import {
  defineResourceAction, preparePatch, readResource, ResourceError, updatedResource, updateResource,
} from './resource-write'

const target = z.object({ id: z.string().uuid() })

export const updateIncidentStatus = defineResourceAction(target.extend({
  status: z.enum(['open', 'in_progress', 'waiting_parts', 'cancelled']),
}).strict(), async (ctx, { id, status }) => preparePatch(ctx, 'incidents', id, {
  status,
  resolved_at: null,
  updated_at: new Date().toISOString(),
}))

export const assignIncident = defineResourceAction(target.extend({
  assigned_to: z.string().trim().min(1).max(200).nullable(),
  assigned_phone: z.string().trim().min(1).max(40).nullable().optional(),
}).strict().refine((b) => b.assigned_to !== null || !b.assigned_phone, 'El teléfono requiere un responsable'),
async (ctx, { id, assigned_to, assigned_phone }) => preparePatch(ctx, 'incidents', id, {
  assigned_to,
  assigned_phone: assigned_phone ?? null,
  updated_at: new Date().toISOString(),
}))

export const resolveIncident = defineResourceAction(target.strict(), async (ctx, { id }) => {
  const { status } = await readResource(ctx, 'incidents', id, 'status')
  if (status === 'resolved') return async () => ({ id })
  if (status === 'cancelled') {
    throw new ResourceError('invalid_state', 'La incidencia debe estar abierta para resolverla', 409)
  }
  return () => {
    const now = new Date().toISOString()
    return updatedResource(updateResource(ctx, 'incidents', id, {
      status: 'resolved',
      resolved_at: now,
      updated_at: now,
    }).eq('status', status), { conflict: true })
  }
})
