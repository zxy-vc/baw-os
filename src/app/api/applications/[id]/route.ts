// BaW OS — Expediente individual de aplicación (vista interna)
//
// BAW-2 (#194): la unidad ya no llega por el embed `unit:units(...)` (con
// service-role no filtra el hijo por org). Se lee aparte con su filtro de org;
// si no es de la org llega en `null`.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireMemberCaller } from '@/lib/admin-auth'
import { readError } from '@/lib/integration-auth'
import { attachInOrg, prepareEmbeds, APPLICATION_UNIT_EMBED } from '@/lib/org-scoped-embed'

// PostgreSQL 22P02: el id de la ruta no es un UUID.
const INVALID_ID = '22P02'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireMemberCaller()
    if (!auth.ok) return apiError(auth.message, auth.status)

    const { id } = await params
    const supabase = createServiceClient()

    const { data, error } = await supabase
      .from('tenant_applications')
      .select('*')
      .eq('id', id)
      .eq('org_id', auth.orgId)
      .maybeSingle()

    // Un id mal formado (22P02) es «no encontrada»; cualquier otro error de
    // lectura es del servicio, no una aplicación inexistente.
    if (error && error.code !== INVALID_ID) return readError(new Error(error.message))
    if (error || !data) return apiError('Aplicación no encontrada', 404)
    const [application] = await attachInOrg(supabase, auth.orgId, [data], APPLICATION_UNIT_EMBED)
    return apiOk(application)
  } catch (err) {
    return apiError(err instanceof Error ? err.message : 'Error interno', 500)
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireMemberCaller()
    if (!auth.ok) return apiError(auth.message, auth.status)

    const { id } = await params
    const supabase = createServiceClient()
    const body = await request.json()

    // Solo permitir actualizar status y notas (whitelist)
    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() }

    if (body.status) {
      updates.status = body.status
      if (body.status === 'approved' || body.status === 'rejected') {
        updates.reviewed_at = new Date().toISOString()
        updates.reviewed_by = body.reviewed_by || auth.userId
      }
    }
    if (body.notes !== undefined) updates.notes = body.notes

    // La aplicación debe ser de la org (404 si no) y su unidad se lee ANTES de
    // escribir: tras el update no queda ninguna lectura que pueda fallar.
    const { data: existing, error: readErr } = await supabase
      .from('tenant_applications')
      .select('id, unit_id')
      .eq('id', id)
      .eq('org_id', auth.orgId)
      .maybeSingle()
    if (readErr && readErr.code !== INVALID_ID) return readError(new Error(readErr.message))
    if (readErr || !existing) return apiError('Aplicación no encontrada', 404)
    let withChildren: Awaited<ReturnType<typeof prepareEmbeds>>
    try {
      withChildren = await prepareEmbeds(supabase, auth.orgId, existing, APPLICATION_UNIT_EMBED)
    } catch (e) {
      return readError(e)
    }

    const { data, error } = await supabase
      .from('tenant_applications')
      .update(updates)
      .eq('id', id)
      .eq('org_id', auth.orgId)
      .select('*')
      .maybeSingle()

    if (error) return apiError(error.message, 500)
    if (!data) return apiError('Aplicación no encontrada', 404)
    // La unidad de una aplicación no cambia por esta ruta; si otro escritor la
    // cambió en medio, no se devuelve una unidad que ya no es la suya.
    return apiOk(data.unit_id === existing.unit_id ? withChildren(data) : { ...data, unit: null })
  } catch (err) {
    return apiError(err instanceof Error ? err.message : 'Error interno', 500)
  }
}
