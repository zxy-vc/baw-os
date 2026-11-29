// BaW OS — Tasks API
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request
// (antes: `getOrgId()`, la org cacheada en el proceso). La entidad ligada a la
// tarea (entity_type / entity_id) debe ser de la org: mismo chequeo que /api/v1.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller, refError, malformedRefField, invalidRefFormat } from '@/lib/integration-auth'
import { checkTaskEntity } from '@/lib/agents/v1/org-refs'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  let query = supabase
    .from('tasks')
    .select('*')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })

  const status = searchParams.get('status')
  if (status && ['pending', 'in_progress', 'done'].includes(status)) {
    query = query.eq('status', status)
  }

  const assigned_to = searchParams.get('assigned_to')
  if (assigned_to) {
    query = query.eq('assigned_to', assigned_to)
  }

  const { data, error } = await query
  if (error) return apiError(error.message, 500)
  return apiOk(data)
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId, body } = caller

  const { title } = body
  if (!title) return apiError('title is required')

  const supabase = createServiceClient()
  // Se valida el valor ORIGINAL: '' / 0 / false ya no se convierten en «sin
  // entidad» en silencio (#196). null y el campo ausente siguen siendo válidos.
  if (malformedRefField([{ table: 'units', id: body.entity_id as string | null | undefined, field: 'entity_id' }])) {
    return invalidRefFormat('entity_id')
  }
  let entityError: string | null
  try {
    entityError = await checkTaskEntity(
      supabase,
      orgId,
      (body.entity_type as string | null | undefined) || null,
      (body.entity_id as string | null | undefined) || null,
      { throwOnError: true },
    )
  } catch (e) {
    return refError(e)
  }
  if (entityError) return apiError(entityError, entityError.startsWith('entity_type') ? 400 : 404)

  const { data, error } = await supabase
    .from('tasks')
    .insert({
      org_id: orgId,
      title,
      description: body.description || null,
      assigned_to: body.assigned_to || null,
      created_by: body.created_by || null,
      entity_type: body.entity_type || null,
      entity_id: body.entity_id || null,
      due_date: body.due_date || null,
      status: body.status || 'pending',
      priority: body.priority || 'normal',
    })
    .select()
    .single()

  if (error) return apiError(error.message, 500)
  return apiOk(data)
}
