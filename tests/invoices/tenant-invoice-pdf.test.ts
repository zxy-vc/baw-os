// BAW-17: el inquilino descarga el PDF de su factura desde el portal (sin sesión).
// Supabase y FacturAPI son dobles: estos tests nunca tocan LIVE. Datos sintéticos.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  downloadInvoice: vi.fn(),
  eqNullBug: () => {
    throw new Error('eq(col, null) no funciona en PostgREST: usar .is(col, null)')
  },
}))
const { eqNullBug } = h

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      const filters: [string, unknown][] = []
      let selected = '*'
      const b = {
        select: (cols?: string) => {
          selected = cols ?? '*'
          return b
        },
        // Como PostgREST: `eq` nunca casa NULL (col = NULL no es true); `is` solo se usa para NULL.
        eq: (k: string, v: unknown) => (
          filters.push([k, v]),
          v === null && eqNullBug(),
          b
        ),
        is: (k: string, v: unknown) => (filters.push([k, v]), b),
        single: () => {
          const rows = (h.tables[table] ?? []).filter((r) =>
            filters.every(([k, v]) => (v === null ? (r[k] ?? null) === null : r[k] === v)),
          )
          // Solo devuelve las columnas pedidas, como PostgREST.
          const pick = (r: Row) =>
            selected === '*'
              ? r
              : Object.fromEntries(selected.split(',').map((c) => [c.trim(), r[c.trim()]]))
          return Promise.resolve(
            rows.length === 1
              ? { data: pick(rows[0]), error: null }
              : { data: null, error: { message: 'not found' } },
          )
        },
      }
      return b
    },
  }),
}))
vi.mock('@/lib/facturapi', () => ({ downloadInvoice: h.downloadInvoice }))

import { GET } from '@/app/api/tenant/[token]/invoices/[id]/pdf/route'

const ORG_A = '00000000-0000-0000-0000-00000000000a'
const ORG_B = '00000000-0000-0000-0000-00000000000b'
const C1 = 'c1111111-1111-1111-1111-111111111111' // contrato del inquilino
const C2 = 'c2222222-2222-2222-2222-222222222222' // otro contrato, misma org
const C3 = 'c3333333-3333-3333-3333-333333333333' // contrato en otra org
const C4 = 'c4444444-4444-4444-4444-444444444444' // archivado
const INV_OWN = 'a1111111-1111-1111-1111-111111111111'
const INV_OTHER_CONTRACT = 'a2222222-2222-2222-2222-222222222222'
const INV_OTHER_ORG = 'a3333333-3333-3333-3333-333333333333'
const INV_ARCHIVED = 'a4444444-4444-4444-4444-444444444444'
const INV_MOCK = 'a5555555-5555-5555-5555-555555555555'
const INV_MISSING = 'a9999999-9999-9999-9999-999999999999'
const TOK1 = 'f0000001-0000-4000-8000-000000000001'
const TOK2 = 'f0000002-0000-4000-8000-000000000002'
const TOK3 = 'f0000003-0000-4000-8000-000000000003'
const TOK4 = 'f0000004-0000-4000-8000-000000000004'
const PDF = new TextEncoder().encode('%PDF-1.4 sintetico')

function call(token: string, id: string) {
  return GET(new NextRequest(`http://localhost/api/tenant/${token}/invoices/${id}/pdf`), {
    params: { token, id },
  })
}

beforeEach(() => {
  h.downloadInvoice.mockReset()
  h.downloadInvoice.mockResolvedValue(new Response(PDF))
  h.tables = {
    contracts: [
      { id: C1, org_id: ORG_A, portal_token: TOK1, portal_enabled: true, archived_at: null },
      { id: C2, org_id: ORG_A, portal_token: TOK2, portal_enabled: true, archived_at: null },
      { id: C3, org_id: ORG_B, portal_token: TOK3, portal_enabled: true, archived_at: null },
      { id: C4, org_id: ORG_A, portal_token: TOK4, portal_enabled: true, archived_at: '2026-01-01T00:00:00Z' },
    ],
    invoices: [
      { id: INV_OWN, org_id: ORG_A, contract_id: C1, facturapi_id: 'fa_own' },
      { id: INV_OTHER_CONTRACT, org_id: ORG_A, contract_id: C2, facturapi_id: 'fa_other_contract' },
      { id: INV_OTHER_ORG, org_id: ORG_B, contract_id: C3, facturapi_id: 'fa_other_org' },
      { id: INV_ARCHIVED, org_id: ORG_A, contract_id: C4, facturapi_id: 'fa_archived' },
      { id: INV_MOCK, org_id: ORG_A, contract_id: C1, facturapi_id: 'mock_123' },
    ],
  }
})

describe('GET /api/tenant/[token]/invoices/[id]/pdf', () => {
  it('token válido + factura propia → 200 PDF con cabeceras privadas', async () => {
    const res = await call(TOK1, INV_OWN)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
    expect(h.downloadInvoice).toHaveBeenCalledWith('fa_own', 'pdf')
  })

  it('factura de otro contrato de la misma org → 404 sin llamar a FacturAPI', async () => {
    const res = await call(TOK1, INV_OTHER_CONTRACT)
    expect(res.status).toBe(404)
    expect(h.downloadInvoice).not.toHaveBeenCalled()
  })

  it('factura de otra org → 404 sin llamar a FacturAPI', async () => {
    const res = await call(TOK1, INV_OTHER_ORG)
    expect(res.status).toBe(404)
    expect(h.downloadInvoice).not.toHaveBeenCalled()
  })

  it('factura inexistente responde igual que una ajena (no enumera)', async () => {
    const ajena = await call(TOK1, INV_OTHER_CONTRACT)
    const faltante = await call(TOK1, INV_MISSING)
    expect(faltante.status).toBe(404)
    expect(await faltante.json()).toEqual(await ajena.json())
    expect(faltante.headers.get('Cache-Control')).toBe('private, no-store')
    expect(ajena.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('factura propia con org distinta a la del contrato → 404', async () => {
    h.tables.invoices.push({ id: 'a6666666-6666-6666-6666-666666666666', org_id: ORG_B, contract_id: C1, facturapi_id: 'fa_x' })
    const res = await call(TOK1, 'a6666666-6666-6666-6666-666666666666')
    expect(res.status).toBe(404)
    expect(h.downloadInvoice).not.toHaveBeenCalled()
  })

  it('token inexistente → 404', async () => {
    const res = await call('no-existe', INV_OWN)
    expect(res.status).toBe(404)
    expect(h.downloadInvoice).not.toHaveBeenCalled()
  })

  it('portal deshabilitado → 404', async () => {
    h.tables.contracts[0].portal_enabled = false
    expect((await call(TOK1, INV_OWN)).status).toBe(404)
  })

  it('contrato archivado → 404 aunque la factura sea suya', async () => {
    const res = await call(TOK4, INV_ARCHIVED)
    expect(res.status).toBe(404)
    expect(h.downloadInvoice).not.toHaveBeenCalled()
  })

  it.each(['no-es-uuid', '1', "' or 1=1 --", '../etc', INV_OWN + 'x', ''])(
    'id malformado %j → 404 sin consultar FacturAPI',
    async (id) => {
      const res = await call(TOK1, id)
      expect(res.status).toBe(404)
      expect(h.downloadInvoice).not.toHaveBeenCalled()
    },
  )

  it('factura de prueba (mock_) → 404; las respuestas de error tampoco se cachean', async () => {
    const res = await call(TOK1, INV_MOCK)
    expect(res.status).toBe(404)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('FacturAPI lanza excepción de red → 502 con no-store', async () => {
    h.downloadInvoice.mockRejectedValue(new Error('ECONNRESET'))
    const res = await call(TOK1, INV_OWN)
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('la ruta no se cachea: force-dynamic y revalidate 0', async () => {
    const mod = await import('@/app/api/tenant/[token]/invoices/[id]/pdf/route')
    expect(mod.dynamic).toBe('force-dynamic')
    expect(mod.revalidate).toBe(0)
  })

  it('FacturAPI falla → 502 con no-store', async () => {
    h.downloadInvoice.mockResolvedValue(null)
    const res = await call(TOK1, INV_OWN)
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  })
})
