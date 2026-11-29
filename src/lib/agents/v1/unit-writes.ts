import { z } from 'zod'
import { defineResourceAction, preparePatch } from './resource-write'

const target = z.object({ id: z.string().uuid() })
const rate = z.number().finite().nonnegative()
export const UNIT_STATUSES = ['available', 'occupied', 'maintenance', 'reserved', 'inactive'] as const

export const updateUnitMetadata = defineResourceAction(target.extend({
  amenities: z.array(z.string().trim().min(1).max(200)).max(100).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  public_name: z.string().trim().min(1).max(200).nullable().optional(),
  public_description: z.string().max(4000).nullable().optional(),
}).strict().refine(({ id, ...changes }) => Object.keys(changes).length > 0, 'Se requiere un cambio'),
async (ctx, { id, ...changes }) => preparePatch(ctx, 'units', id, { ...changes, updated_at: new Date().toISOString() }))

export const updateUnitStatus = defineResourceAction(target.extend({
  status: z.enum(UNIT_STATUSES),
}).strict(), async (ctx, { id, status }) => preparePatch(ctx, 'units', id, {
  status,
  updated_at: new Date().toISOString(),
}), { requireApproval: true })

export const updateUnitPricing = defineResourceAction(target.extend({
  base_rate_mxn: rate.nullable().optional(),
  monthly_rate_mxn: rate.nullable().optional(),
  cleaning_fee_mxn: rate.optional(),
}).strict().refine(({ id, ...changes }) => Object.keys(changes).length > 0, 'Se requiere un cambio'),
async (ctx, { id, ...changes }) => preparePatch(ctx, 'units', id, {
  ...changes,
  updated_at: new Date().toISOString(),
}), { requireApproval: true })
