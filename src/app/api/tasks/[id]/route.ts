// BaW OS — Tasks PATCH API
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request.
// Una tarea de otra org responde 404.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireIntegrationCaller } from '@/lib/integration-auth'

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId, body } = caller
  const id = params.id

  // Only allow specific fields to be updated
  const allowed: Record<string, unknown> = {}
  if (body.status !== undefined) allowed.status = body.status
  if (body.assigned_to !== undefined) allowed.assigned_to = body.assigned_to
  if (body.title !== undefined) allowed.title = body.title
  if (body.description !== undefined) allowed.description = body.description
  if (body.priority !== undefined) allowed.priority = body.priority
  if (body.due_date !== undefined) allowed.due_date = body.due_date

  if (Object.keys(allowed).length === 0) {
    return apiError('No valid fields to update')
  }

  const supabase = createServiceClient()
  const { data, error } = await supabase
    .from('tasks')
    .update(allowed)
    .eq('id', id)
    .eq('org_id', orgId)
    .select()
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Task not found', 404)
  return apiOk(data)
}
