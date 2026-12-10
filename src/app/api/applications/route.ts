// BaW OS — CRUD de aplicaciones de inquilinos (vista interna Maribel)
//
// BAW-2 (#194): la unidad de una aplicación queda aislada por org. El POST
// valida que `unit_id` sea de la org, y las lecturas ya no usan el embed
// `unit:units(...)` (con service-role no filtra el hijo por org): la unidad se
// lee aparte con su propio filtro, y si no es de la org llega en `null`.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import { requireMemberCaller } from '@/lib/admin-auth'
import { rejectForeignRefs } from '@/lib/integration-auth'
import { attachInOrg, APPLICATION_UNIT_EMBED } from '@/lib/org-scoped-embed'

export async function GET(request: NextRequest) {
  try {
    // Guard: solo miembros de la org. Antes NO había auth y expedientes (PII de
    // aplicantes: nombre, aval, ingresos) quedaban expuestos a internet.
    const auth = await requireMemberCaller()
    if (!auth.ok) return apiError(auth.message, auth.status)

    const supabase = createServiceClient()
    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const unitId = searchParams.get('unit_id')

    let query = supabase
      .from('tenant_applications')
      .select('*')
      .eq('org_id', auth.orgId)

    if (status) query = query.eq('status', status)
    if (unitId) query = query.eq('unit_id', unitId)

    const { data, error } = await query.order('created_at', { ascending: false })
    if (error) return apiError(error.message, 500)
    return apiOk(await attachInOrg(supabase, auth.orgId, data || [], APPLICATION_UNIT_EMBED))
  } catch (err) {
    return apiError(err instanceof Error ? err.message : 'Error interno', 500)
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireMemberCaller()
    if (!auth.ok) return apiError(auth.message, auth.status)

    const supabase = createServiceClient()
    const body = await request.json()

    // La unidad debe ser de la org del caller (antes se guardaba cualquier id).
    // El formulario manda '' cuando no hay unidad: es la única forma, junto con
    // null o el campo ausente, de decir «sin unidad». 0, false u otro valor que
    // no sea un id se rechaza (400) en vez de guardarse como «sin unidad».
    const unitId: string | null = body.unit_id === '' || body.unit_id === undefined ? null : body.unit_id
    const rejected = await rejectForeignRefs(supabase, auth.orgId, [{ table: 'units', id: unitId, field: 'unit_id' }])
    if (rejected) return rejected

    const { data, error } = await supabase
      .from('tenant_applications')
      .insert({
        org_id: auth.orgId,
        unit_id: unitId,
        contract_type: body.contract_type || null,
      })
      .select()
      .single()

    if (error) return apiError(error.message, 500)

    // Generar link público
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://baw-os.vercel.app'
    const link = `${appUrl}/apply/${data.token}`

    return apiOk({ ...data, link })
  } catch (err) {
    return apiError(err instanceof Error ? err.message : 'Error interno', 500)
  }
}
