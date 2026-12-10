// BaW OS — Tenant portal: descarga del PDF de una factura propia
// Ruta pública (sin sesión): la autorización es el portal_token del contrato.
// La factura debe pertenecer a ESE contrato y a su org. Cualquier otro caso
// responde el mismo 404 genérico, para no revelar si la factura existe.
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { invoicePdfResponse } from '@/lib/invoice-pdf'

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!

// Autorización en vivo: sin caché de datos de Next (los fetch de supabase-js
// la usan por defecto) para que deshabilitar/archivar/rotar el token surta
// efecto de inmediato.
export const dynamic = 'force-dynamic'
export const revalidate = 0

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_STORE = { 'Cache-Control': 'private, no-store' }

function createPortalClient() {
  return createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
  })
}

function notFound() {
  return NextResponse.json(
    { error: 'No encontrado' },
    { status: 404, headers: NO_STORE }
  )
}

export async function GET(
  _request: NextRequest,
  { params }: { params: { token: string; id: string } }
) {
  const { token, id } = params
  if (!token || !UUID.test(id)) return notFound()

  const supabase = createPortalClient()

  const { data: contract, error } = await supabase
    .from('contracts')
    .select('id, org_id')
    .eq('portal_token', token)
    .eq('portal_enabled', true)
    .is('archived_at', null)
    .single()

  if (error || !contract || !contract.org_id) return notFound()

  const { data: invoice } = await supabase
    .from('invoices')
    .select('facturapi_id')
    .eq('id', id)
    .eq('contract_id', contract.id)
    .eq('org_id', contract.org_id)
    .single()

  if (!invoice) return notFound()

  return invoicePdfResponse(invoice, id, NO_STORE)
}
