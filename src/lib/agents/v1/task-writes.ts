import { z } from 'zod'
import { defineResourceAction, preparePatch } from './resource-write'

const target = z.object({ id: z.string().uuid() })
const dueDate = z.string().date().refine((date) => !date.startsWith('0000-'))

export const updateTask = defineResourceAction(target.extend({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(4000).nullable().optional(),
  due_date: dueDate.nullable().optional(),
  priority: z.enum(['urgent', 'normal', 'low']).optional(),
  status: z.enum(['pending', 'in_progress']).optional(),
}).strict().refine(({ id, ...changes }) => Object.keys(changes).length > 0, 'Se requiere un cambio'),
async (ctx, { id, ...changes }) => preparePatch(ctx, 'tasks', id, changes))

export const assignTask = defineResourceAction(target.extend({
  assigned_to: z.string().trim().min(1).max(200).nullable(),
}).strict(), async (ctx, { id, assigned_to }) => preparePatch(ctx, 'tasks', id, { assigned_to }))

export const completeTask = defineResourceAction(target.strict(),
  async (ctx, { id }) => preparePatch(ctx, 'tasks', id, { status: 'done' }))
