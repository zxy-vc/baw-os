import { z } from 'zod'
import {
  defineResourceAction, preparePatch, readResource, ResourceError, updatedResource, updateResource,
} from './resource-write'

const money = z.number().finite().max(99_999_999.99)
const updateSchema = z.object({
  id: z.string().uuid(),
  start_date: z.string().date().optional(),
  end_date: z.string().date().nullable().optional(),
  monthly_amount: money.positive().optional(),
  deposit_amount: money.nonnegative().nullable().optional(),
  payment_day: z.number().int().min(1).max(31).optional(),
  notes: z.string().max(4000).nullable().optional(),
}).strict().refine(({ id, ...changes }) => Object.keys(changes).length > 0, 'Se requiere un cambio')

export const updateContract = defineResourceAction(updateSchema, async (ctx, { id, ...changes }) => {
  const patch = { ...changes, updated_at: new Date().toISOString() }
  if (changes.start_date === undefined && changes.end_date === undefined) {
    return preparePatch(ctx, 'contracts', id, patch)
  }

  const current = await readResource(ctx, 'contracts', id, 'start_date, end_date') as {
    start_date: string
    end_date: string | null
  }
  const start = changes.start_date ?? current.start_date
  const end = changes.end_date === undefined ? current.end_date : changes.end_date
  if (end !== null && end < start) {
    throw new ResourceError('invalid_range', 'end_date debe ser igual o posterior a start_date', 400)
  }

  return () => {
    const query = updateResource(ctx, 'contracts', id, patch).eq('start_date', current.start_date)
    const unchanged = current.end_date === null ? query.is('end_date', null) : query.eq('end_date', current.end_date)
    return updatedResource(unchanged, { conflict: true })
  }
}, { requireApproval: true })
