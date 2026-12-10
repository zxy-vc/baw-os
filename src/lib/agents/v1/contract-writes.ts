import { z } from 'zod'
import { defineResourceAction, preparePatch } from './resource-write'

const money = z.number().finite().max(99_999_999.99)
const cents = (value: number) => Number(value.toFixed(2)) === value
const updateSchema = z.object({
  id: z.string().uuid(),
  monthly_amount: money.min(0.01).refine(cents).optional(),
  deposit_amount: money.nonnegative().refine(cents).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
}).strict().refine(({ id, ...changes }) => Object.keys(changes).length > 0, 'Se requiere un cambio')

export const updateContract = defineResourceAction(updateSchema, async (ctx, { id, ...changes }) =>
  preparePatch(ctx, 'contracts', id, { ...changes, updated_at: new Date().toISOString() }))
