import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { v1Write } from './handler'
import { v1Error, v1Ok } from './responses'
import { isConfirmedRollback } from './idempotency'

type Payload = Record<string, unknown>
type WriteResult = { id: string }
type Commit = () => Promise<WriteResult>
type ResourceTable = 'incidents' | 'tasks' | 'units' | 'contracts'

export interface ResourceContext {
  db: ReturnType<typeof createServiceClient>
  orgId: string
}

export class ResourceError extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly rolledBack = false) {
    super(message)
  }
}

function writeError(error: unknown) {
  if (error instanceof ResourceError) return v1Error(error.code, error.message, error.status)
  return v1Error('write_error', 'No se pudo verificar o ejecutar la escritura', 500)
}

export interface ResourceAction {
  parse: (input: unknown) => Payload
  prepare: (ctx: ResourceContext, input: unknown) => Promise<Commit>
}

export function defineResourceAction<T extends Payload>(
  schema: z.ZodType<T>,
  prepare: (ctx: ResourceContext, payload: T) => Promise<Commit>,
): ResourceAction {
  return {
    parse: (input) => schema.parse(input),
    prepare: (ctx, input) => prepare(ctx, schema.parse(input)),
  }
}

const requestBody = z.object({ action: z.string().optional() }).passthrough()

export function v1ResourceWrite(opts: {
  scopes: string[]
  endpoint: string
  actions: Record<string, ResourceAction>
}) {
  const names = Object.keys(opts.actions)
  return v1Write<Payload & { action: string }>({
    ...opts,
    method: 'PATCH',
    guardIdempotency: true,
    actionType: (body) => body.action,
    validate: (raw, req) => {
      const { action = names.length === 1 ? names[0] : undefined, ...fields } = requestBody.parse(raw)
      if (!action || !Object.hasOwn(opts.actions, action)) throw new Error('Acción inválida')
      if (Object.hasOwn(fields, 'id')) throw new Error('El id se toma de la ruta')
      const id = req.nextUrl.pathname.replace(/\/$/, '').split('/').pop()
      const payload = { ...fields, id }
      return { ...opts.actions[action].parse(payload), action }
    },
    beforeApproval: async ({ auth, body }) => {
      try {
        const { action, ...payload } = body
        await opts.actions[action].prepare({ db: createServiceClient(), ...auth }, payload)
        return null
      } catch (error) {
        return writeError(error)
      }
    },
    handler: async ({ auth, body, recordAction, markWriteStarted }) => {
      const { action, ...payload } = body
      let releaseRolledBack: (() => Promise<void>) | undefined
      try {
        const commit = await opts.actions[action].prepare({ db: createServiceClient(), ...auth }, payload)
        releaseRolledBack = await markWriteStarted?.()
        const result = await commit()
        await recordAction({ actionType: action, entityType: action.split('.')[0], entityId: result.id, payload, result })
        return v1Ok(result)
      } catch (error) {
        if (error instanceof ResourceError && error.rolledBack) await releaseRolledBack?.()
        return writeError(error)
      }
    },
  })
}

export async function readResource(ctx: ResourceContext, table: ResourceTable, id: string, columns = 'id') {
  const query = ctx.db.from(table).select(columns).eq('org_id', ctx.orgId).eq('id', id)
  if (table === 'units' || table === 'contracts') query.is('archived_at', null)
  const { data, error } = await query.maybeSingle()
  if (error) throw new ResourceError('query_error', 'No se pudo consultar el recurso', 500)
  if (!data) throw new ResourceError('not_found', 'Recurso no encontrado en esta organización', 404)
  return data as unknown as Row
}

type Row = Record<string, unknown>

export function updateResource(ctx: ResourceContext, table: ResourceTable, id: string, changes: Row) {
  const query = ctx.db.from(table).update(changes).eq('org_id', ctx.orgId).eq('id', id)
  if (table === 'units' || table === 'contracts') query.is('archived_at', null)
  return query
}

export async function updatedResource(
  query: ReturnType<typeof updateResource>,
  { conflict = false } = {},
): Promise<WriteResult> {
  const { data, error } = await query.select('id').maybeSingle()
  if (error) {
    throw new ResourceError('update_error', 'No se pudo actualizar el recurso', 500, isConfirmedRollback(error.code))
  }
  if (!data && conflict) throw new ResourceError('resource_changed', 'El recurso cambió durante la operación', 409)
  if (!data) throw new ResourceError('not_found', 'Recurso no encontrado en esta organización', 404)
  return { id: data.id as string }
}

export async function preparePatch(ctx: ResourceContext, table: ResourceTable, id: string, changes: Row) {
  await readResource(ctx, table, id)
  return () => updatedResource(updateResource(ctx, table, id, changes))
}
