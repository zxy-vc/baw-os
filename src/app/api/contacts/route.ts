// BaW OS — Contacts CRM API
//
// BAW-2 (#72): GET, POST y PATCH son de integración. API key + org explícita
// validada por request (antes: `getOrgId()`, la org cacheada en el proceso). El
// PATCH usa lista blanca de campos (antes `update({ ...updates })`: aceptaba
// archived_at o cualquier columna).
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireAdminCaller } from '@/lib/admin-auth'
import { requireIntegrationCaller, pickAllowedFields } from '@/lib/integration-auth'
import { OCCUPANT_FIELDS } from '@/lib/legacy-fields'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  let query = supabase
    .from('occupants')
    .select('*')
    .eq('org_id', orgId)
    .order('name')

  const search = searchParams.get('search')
  if (search) {
    query = query.or(`name.ilike.%${search}%,phone.ilike.%${search}%,email.ilike.%${search}%`)
  }

  const type = searchParams.get('type')
  if (type && ['ltr', 'str', 'both'].includes(type)) {
    query = query.eq('type', type)
  }

  const { data: contacts, error } = await query

  if (error) return apiError(error.message, 500)

  // Enrich with reservation count — indexed lookup O(n+m) instead of O(n×m)
  const names = (contacts || []).map((c) => c.name).filter(Boolean)
  const emails = (contacts || []).map((c) => c.email).filter(Boolean)

  if (!contacts?.length) return apiOk([])

  const { data: resCounts } = await supabase
    .from('reservations')
    .select('guest_name, guest_email, check_in')
    .eq('organization_id', orgId)
    .or(`guest_name.in.(${names.map((n: string) => `"${n}"`).join(',')}),guest_email.in.(${emails.map((e: string) => `"${e}"`).join(',')})`)
    .order('check_in', { ascending: false })

  // Build lookup maps for O(1) access
  const countByName = new Map<string, { count: number; last: string | null }>()
  const countByEmail = new Map<string, { count: number; last: string | null }>()

  for (const r of resCounts || []) {
    if (r.guest_name) {
      const entry = countByName.get(r.guest_name)
      if (entry) { entry.count++ }
      else { countByName.set(r.guest_name, { count: 1, last: r.check_in }) }
    }
    if (r.guest_email) {
      const entry = countByEmail.get(r.guest_email)
      if (entry) { entry.count++ }
      else { countByEmail.set(r.guest_email, { count: 1, last: r.check_in }) }
    }
  }

  const enriched = contacts.map((c) => {
    const byName = countByName.get(c.name)
    const byEmail = c.email ? countByEmail.get(c.email) : undefined
    const reservation_count = Math.max(byName?.count || 0, byEmail?.count || 0)
    const last_reservation = byName?.last || byEmail?.last || null
    return { ...c, reservation_count, last_reservation }
  })

  return apiOk(enriched)
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId, body } = caller

  const { name } = body
  if (!name) return apiError('name is required')

  const supabase = createServiceClient()
  const { data, error } = await supabase
    .from('occupants')
    .insert({
      org_id: orgId,
      name,
      phone: body.phone || null,
      email: body.email || null,
      type: body.type || 'both',
      notes: body.notes || null,
    })
    .select()
    .single()

  if (error) return apiError(error.message, 500)
  return apiOk(data)
}

export async function PATCH(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const { id, ...updates } = caller.body
  if (typeof id !== 'string' || !id) return apiError('id is required')

  const picked = pickAllowedFields(updates, OCCUPANT_FIELDS)
  if (!picked.ok) return picked.response
  if (Object.keys(picked.values).length === 0) return apiError('No valid fields to update')

  const supabase = createServiceClient()
  const { data, error } = await supabase
    .from('occupants')
    .update({ ...picked.values, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('org_id', orgId)
    .select()
    .maybeSingle()

  if (error) return apiError(error.message, 500)
  if (!data) return apiError('Contact not found', 404)
  return apiOk(data)
}

// BAW-2: DELETE solo con sesión owner/admin de la org activa y acotado a esa
// org (antes API key global → borraba contactos de cualquier org por id).
//
// El borrado FÍSICO queda deshabilitado: las FKs son por id (no por (org_id,
// id)) y stay_occupants (CASCADE), crm_contacts / reservations /
// payment_receipts (SET NULL) lo referencian, así que borrar una fila propia
// podía borrar o modificar filas de OTRA org (también de forma transitiva y en
// carrera con inserciones concurrentes). Sin una migración que lo haga atómico
// no hay forma segura de garantizarlo → id ajeno 404 (sin revelar existencia),
// id propio 409 con la alternativa: archivar vía POST /api/lifecycle { entity:
// 'occupant', action: 'archive' }.
export async function DELETE(request: NextRequest) {
  const auth = await requireAdminCaller()
  if (!auth.ok) return apiError(auth.message, auth.status)
  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  const { data: existing } = await supabase
    .from('occupants')
    .select('id')
    .eq('id', id)
    .eq('org_id', auth.orgId)
    .maybeSingle()
  if (!existing) return apiError('Contact not found', 404)

  return apiError('No se puede eliminar un contacto. Archívalo en su lugar (Ciclo de vida → Archivar).', 409)
}
