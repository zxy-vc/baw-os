import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { v1Write } from './handler'
import { v1Error, v1Ok } from './responses'
import type { DispatchContext, DispatchResult } from './dispatcher'

type Payload = Record<string, unknown>
type WriteResult = { id: string }
type Commit = () => Promise<WriteResult>
type ResourceTable = 'reservations' | 'incidents' | 'tasks' | 'units' | 'contracts'

export interface ResourceContext {
  db: ReturnType<typeof createServiceClient>
  orgId: string
  agentId: string
  approvalId?: string
}

export class ResourceError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message)
  }
}

function writeError(error: unknown) {
  if (error instanceof ResourceError) return v1Error(error.code, error.message, error.status)
  return v1Error('write_error', 'No se pudo verificar o ejecutar la escritura', 500)
}

interface ResourceAction {
  parse: (input: unknown) => Payload
  prepare: (ctx: ResourceContext, input: unknown) => Promise<Commit>
  requireApproval: boolean
}

export function defineResourceAction<T extends Payload>(
  schema: z.ZodType<T>,
  prepare: (ctx: ResourceContext, payload: T) => Promise<Commit>,
  { requireApproval = false } = {},
): ResourceAction {
  return {
    parse: (input) => schema.parse(input),
    prepare: (ctx, input) => prepare(ctx, schema.parse(input)),
    requireApproval,
  }
}

export async function dispatchResourceAction(
  db: ResourceContext['db'],
  ctx: DispatchContext,
  action: ResourceAction,
): Promise<DispatchResult> {
  try {
    const { action: requestedAction, ...payload } = ctx.payload
    if (requestedAction !== undefined && requestedAction !== ctx.actionType) {
      return { ok: false, error: 'La acción no coincide con la aprobación' }
    }
    const commit = await action.prepare({ db, ...ctx }, payload)
    const result = await commit()
    return { ok: true, result, entityType: ctx.actionType.split('.')[0], entityId: result.id }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof ResourceError ? error.message : 'No se pudo verificar o ejecutar la acción aprobada',
    }
  }
}

const requestBody = z.object({ action: z.string().optional() }).passthrough()

export function v1ResourceWrite(opts: {
  scopes: string[]
  endpoint: string
  method: 'POST' | 'PATCH'
  actions: Record<string, ResourceAction>
}) {
  const names = Object.keys(opts.actions)
  return v1Write({
    ...opts,
    guardIdempotency: true,
    actionType: (body) => body.action as string,
    requireApproval: (body) => opts.actions[body.action as string].requireApproval,
    validate: (raw, req) => {
      const { action = names.length === 1 ? names[0] : undefined, ...fields } = requestBody.parse(raw)
      if (!action || !Object.hasOwn(opts.actions, action)) throw new Error('Acción inválida')
      if (Object.hasOwn(fields, 'id')) throw new Error('El id se toma de la ruta')
      const payload = opts.method === 'PATCH'
        ? { ...fields, id: req.nextUrl.pathname.replace(/\/$/, '').split('/').pop() }
        : fields
      return { ...opts.actions[action].parse(payload), action }
    },
    beforeApproval: async ({ auth, body }) => {
      try {
        const { action, ...payload } = body
        await opts.actions[action as string].prepare({ db: createServiceClient(), ...auth }, payload)
        return null
      } catch (error) {
        return writeError(error)
      }
    },
    handler: async ({ auth, body, recordAction }) => {
      const { action, ...payload } = body
      const actionType = action as string
      try {
        const commit = await opts.actions[actionType].prepare({ db: createServiceClient(), ...auth }, payload)
        const result = await commit()
        await recordAction({ actionType, entityType: actionType.split('.')[0], entityId: result.id, payload, result })
        return v1Ok(result)
      } catch (error) {
        return writeError(error)
      }
    },
  })
}

const orgColumn = (table: ResourceTable) => table === 'reservations' ? 'organization_id' : 'org_id'

export async function readResource(ctx: ResourceContext, table: ResourceTable, id: string, columns = 'id') {
  const { data, error } = await ctx.db.from(table)
    .select(columns).eq(orgColumn(table), ctx.orgId).eq('id', id).maybeSingle()
  if (error) throw new ResourceError('query_error', 'No se pudo consultar el recurso', 500)
  if (!data) throw new ResourceError('not_found', 'Recurso no encontrado en esta organización', 404)
  return data as unknown as Row
}

type Row = Record<string, unknown>

export function updateResource(ctx: ResourceContext, table: ResourceTable, id: string, changes: Row) {
  return ctx.db.from(table).update(changes).eq(orgColumn(table), ctx.orgId).eq('id', id)
}

export async function updatedResource(
  query: ReturnType<typeof updateResource>,
  { conflict = false } = {},
): Promise<WriteResult> {
  const { data, error } = await query.select('id').maybeSingle()
  if (error) throw new ResourceError('update_error', 'No se pudo actualizar el recurso', 500)
  if (!data && conflict) throw new ResourceError('resource_changed', 'El recurso cambió durante la operación', 409)
  if (!data) throw new ResourceError('not_found', 'Recurso no encontrado en esta organización', 404)
  return { id: data.id as string }
}

export async function preparePatch(ctx: ResourceContext, table: ResourceTable, id: string, changes: Row) {
  await readResource(ctx, table, id)
  return () => updatedResource(updateResource(ctx, table, id, changes))
}
