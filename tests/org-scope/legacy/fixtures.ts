// BAW-2 (#72) — Datos y helpers compartidos por los tests de endpoints legacy.
//
// Dos orgs (A y B) con filas en cada tabla. Todo dato de B lleva la marca
// `ZZ-B` en algún campo de texto: si aparece en una respuesta pedida para A, es
// una fuga. Hay además filas de A que apuntan a hijos de B por FK (las FKs son
// por id, no por (org_id, id)): esos hijos nunca deben viajar en la respuesta.
//
// Los vi.mock van en cada archivo de test (vitest los eleva por archivo); aquí
// solo hay datos y funciones puras.
import { expect, it } from 'vitest'
import { NextRequest } from 'next/server'
import type { Row } from '../../helpers/fake-supabase'

export const ORG_A = '00000000-0000-4000-8000-00000000000a'
export const ORG_B = '00000000-0000-4000-8000-00000000000b'
export const ORG_MISSING = '00000000-0000-4000-8000-0000000000ff'
export const SLUG_A = 'org-a'
export const SLUG_B = 'org-b'
export const LEGACY_KEY = 'legacy-shared-key'
/** Valor de BAWOS_API_KEY_ORG_IDS en los tests: la llave habilitada para A y B. */
export const KEY_ORGS = `${ORG_A},${ORG_B}`

/** Cualquier rastro de la org B en una respuesta. */
export const B_DATA = /ZZ-B|00000000-0000-4000-8000-00000000000b/

export type Tables = Record<string, Row[]>

export function seedTables(): Tables {
  return {
    organizations: [
      { id: ORG_A, slug: SLUG_A, name: 'Org A', created_at: '2026-01-01' },
      { id: ORG_B, slug: SLUG_B, name: 'ZZ-B Org', created_at: '2026-02-01' },
    ],
    platform_admins: [],
    org_members: [
      { user_id: 'u-owner-a', org_id: ORG_A, role: 'pm_owner', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-admin-a', org_id: ORG_A, role: 'pm_admin', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-operator-a', org_id: ORG_A, role: 'pm_operator', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-viewer-a', org_id: ORG_A, role: 'pm_viewer', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-owner-b', org_id: ORG_B, role: 'pm_owner', created_at: '2026-01-01', is_active: true },
      // Miembro de A y de B; la cookie de org activa decide.
      { user_id: 'u-multi', org_id: ORG_A, role: 'pm_admin', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-multi', org_id: ORG_B, role: 'pm_admin', created_at: '2026-02-01', is_active: true },
      // Owner de A con la membresía revocada.
      { user_id: 'u-revoked-a', org_id: ORG_A, role: 'pm_owner', created_at: '2026-01-01', is_active: false },
    ],
    buildings: [
      { id: 'bld-a', org_id: ORG_A, name: 'Torre A' },
      { id: 'bld-b', org_id: ORG_B, name: 'ZZ-B Torre' },
    ],
    units: [
      { id: 'unit-a', org_id: ORG_A, number: 'A-101', type: 'LTR', status: 'occupied', building_id: 'bld-a' },
      { id: 'unit-a2', org_id: ORG_A, number: 'A-102', type: 'STR', status: 'available', building_id: 'bld-a' },
      { id: 'unit-b', org_id: ORG_B, number: 'ZZ-B-201', type: 'LTR', status: 'occupied', building_id: 'bld-b' },
    ],
    occupants: [
      { id: 'occ-a', org_id: ORG_A, name: 'Ana', phone: '5215550000001', email: 'ana@a.test', type: 'ltr' },
      { id: 'occ-b', org_id: ORG_B, name: 'ZZ-B Beto', phone: '5215550000002', email: 'beto@zz-b.test', type: 'ltr' },
    ],
    contracts: [
      { id: 'ct-a', org_id: ORG_A, unit_id: 'unit-a', occupant_id: 'occ-a', status: 'active', payment_day: 1, monthly_amount: 1000 },
      { id: 'ct-b', org_id: ORG_B, unit_id: 'unit-b', occupant_id: 'occ-b', status: 'active', payment_day: 1, monthly_amount: 2000, notes: 'ZZ-B contrato' },
      // Contrato de A cuyos hijos son de B.
      { id: 'ct-a-xkids', org_id: ORG_A, unit_id: 'unit-b', occupant_id: 'occ-b', status: 'active', payment_day: 1, monthly_amount: 1500 },
    ],
    payments: [
      { id: 'pay-a', org_id: ORG_A, contract_id: 'ct-a', status: 'pending', amount: 1000, due_date: '2026-11-05' },
      { id: 'pay-b', org_id: ORG_B, contract_id: 'ct-b', status: 'pending', amount: 2000, due_date: '2026-11-05', notes: 'ZZ-B pago' },
      // Pago de A colgado de un contrato de B.
      { id: 'pay-a-xct', org_id: ORG_A, contract_id: 'ct-b', status: 'pending', amount: 700, due_date: '2026-11-05' },
    ],
    // reservations usa organization_id (no org_id).
    reservations: [
      { id: 'res-a', organization_id: ORG_A, unit_id: 'unit-a', guest_name: 'Ana', guest_email: 'ana@a.test', check_in: '2026-12-01', check_out: '2026-12-05', status: 'confirmed' },
      { id: 'res-b', organization_id: ORG_B, unit_id: 'unit-b', guest_name: 'ZZ-B huésped', guest_email: 'beto@zz-b.test', check_in: '2026-12-01', check_out: '2026-12-05', status: 'confirmed' },
      // Reserva de A sobre una unidad de B.
      { id: 'res-a-xunit', organization_id: ORG_A, unit_id: 'unit-b', guest_name: 'Alma', guest_email: 'alma@a.test', check_in: '2026-12-10', check_out: '2026-12-12', status: 'confirmed' },
    ],
    tasks: [
      { id: 'task-a', org_id: ORG_A, title: 'Tarea A', status: 'pending', priority: 'normal' },
      { id: 'task-b', org_id: ORG_B, title: 'ZZ-B tarea', status: 'pending', priority: 'normal' },
    ],
    incidents: [
      { id: 'inc-a', org_id: ORG_A, unit_id: 'unit-a', title: 'Fuga A', status: 'open', priority: 'high' },
      { id: 'inc-b', org_id: ORG_B, unit_id: 'unit-b', title: 'ZZ-B fuga', status: 'open', priority: 'high' },
      // Incidencia de A sobre una unidad de B.
      { id: 'inc-a-xunit', org_id: ORG_A, unit_id: 'unit-b', title: 'Ruido A', status: 'open', priority: 'low' },
    ],
    expenses: [
      { id: 'exp-a', org_id: ORG_A, category: 'limpieza', amount: 100, expense_date: '2026-11-03' },
      { id: 'exp-b', org_id: ORG_B, category: 'limpieza', amount: 200, expense_date: '2026-11-03', notes: 'ZZ-B gasto' },
    ],
    ancillary_assets: [
      { id: 'asset-a', org_id: ORG_A, building_id: 'bld-a', kind: 'storage', label: 'Bodega A' },
      { id: 'asset-b', org_id: ORG_B, building_id: 'bld-b', kind: 'storage', label: 'ZZ-B bodega' },
      // Activo de A que apunta a un edificio de B.
      { id: 'asset-a-xbld', org_id: ORG_A, building_id: 'bld-b', kind: 'billboard', label: 'Espectacular A' },
    ],
    ancillary_charges: [
      { id: 'chg-a', org_id: ORG_A, contract_id: 'ct-a', asset_id: 'asset-a', kind: 'storage', amount: 300 },
      { id: 'chg-b', org_id: ORG_B, contract_id: 'ct-b', asset_id: 'asset-b', kind: 'storage', amount: 400, notes: 'ZZ-B cargo' },
      // Cargo de A que apunta a un contrato y a un activo de B.
      { id: 'chg-a-x', org_id: ORG_A, contract_id: 'ct-b', asset_id: 'asset-b', kind: 'parking', amount: 500 },
    ],
    payment_ledger: [
      { id: 'led-a', org_id: ORG_A, contract_id: 'ct-a', unit_id: 'unit-a', amount: 1000, tenant_name: 'Ana' },
      { id: 'led-b', org_id: ORG_B, contract_id: 'ct-b', unit_id: 'unit-b', amount: 2000, tenant_name: 'ZZ-B Beto' },
    ],
    webhook_events: [
      { id: 'ev-a', org_id: ORG_A, event_type: 'payment.received', payload: {}, read: false },
      { id: 'ev-a2', org_id: ORG_A, event_type: 'incident.opened', payload: {}, read: false },
      { id: 'ev-a-read', org_id: ORG_A, event_type: 'incident.opened', payload: {}, read: true },
      { id: 'ev-b', org_id: ORG_B, event_type: 'payment.received', payload: { note: 'ZZ-B evento' }, read: false },
    ],
    audit_log: [],
    whatsapp_notifications: [],
  }
}

export const snapshot = (tables: Tables): Tables => JSON.parse(JSON.stringify(tables))

export interface CallInit {
  /** Valor del header x-api-key; undefined = sin llave. */
  key?: string
  /** Headers extra (p.ej. x-baw-org-id). */
  headers?: Record<string, string>
  /** Query string extra, sin `?` (p.ej. 'org=org-a'). */
  query?: string
  body?: unknown
}

/** Headers de una integración válida actuando sobre `orgId`. */
export const asOrg = (orgId: string): CallInit => ({ key: LEGACY_KEY, headers: { 'x-baw-org-id': orgId } })

export function buildRequest(method: string, path: string, init: CallInit = {}): NextRequest {
  const sep = path.includes('?') ? '&' : '?'
  const url = `http://localhost${path}${init.query ? sep + init.query : ''}`
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  if (init.key !== undefined) headers['x-api-key'] = init.key
  const hasBody = init.body !== undefined && method !== 'GET' && method !== 'HEAD'
  if (hasBody) headers['content-type'] = 'application/json'
  return new NextRequest(url, {
    method,
    headers,
    ...(hasBody ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) } : {}),
  })
}

export interface GuardCtx {
  /** Llama al endpoint con un body/params válidos para la org A, salvo lo que diga `init`. */
  call: (init: CallInit) => Promise<Response>
  tables: () => Tables
  loginAs: (userId: string | null, activeOrg?: string) => void
  /** true si el endpoint también acepta sesión (entonces no se prueba «sesión → 401»). */
  acceptsSession?: boolean
}

/**
 * Guardas comunes de un endpoint de integración: sin llave, sin org, org
 * inválida o ambigua → rechazo, y ninguna tabla cambia.
 */
export function integrationGuards(ctx: GuardCtx) {
  const untouched = async (init: CallInit, status: number, message?: RegExp) => {
    const before = snapshot(ctx.tables())
    const res = await ctx.call(init)
    expect(res.status).toBe(status)
    const text = await res.text()
    if (message) expect(text).toMatch(message)
    expect(text).not.toMatch(B_DATA)
    expect(ctx.tables()).toEqual(before)
  }

  it('sin API key y sin sesión → 401', async () => {
    ctx.loginAs(null)
    await untouched({ headers: { 'x-baw-org-id': ORG_A } }, 401)
  })

  it('API key incorrecta → 401', async () => {
    ctx.loginAs(null)
    await untouched({ key: 'otra-llave', headers: { 'x-baw-org-id': ORG_A } }, 401)
  })

  if (!ctx.acceptsSession) {
    it('una sesión (owner de A) no abre un endpoint de integración → 401', async () => {
      ctx.loginAs('u-owner-a')
      await untouched({ headers: { 'x-baw-org-id': ORG_A } }, 401)
    })
  }

  it('API key sin org explícita → 400 (ya no cae a una org por defecto)', async () => {
    ctx.loginAs(null)
    await untouched({ key: LEGACY_KEY }, 400, /Org explícita requerida/)
  })

  it('API key + org inexistente → 400', async () => {
    ctx.loginAs(null)
    await untouched({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_MISSING } }, 400, /no encontrada/)
  })

  it('API key + org_id mal formado → 400', async () => {
    ctx.loginAs(null)
    await untouched({ key: LEGACY_KEY, headers: { 'x-baw-org-id': 'baw' } }, 400, /UUID/)
  })

  it('API key + selectores que apuntan a orgs distintas → 400', async () => {
    ctx.loginAs(null)
    await untouched(
      { key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A }, query: `org=${SLUG_B}` },
      400,
      /organizaciones distintas/,
    )
  })

  it('API key habilitada solo para otra org (BAWOS_API_KEY_ORG_IDS) → 403', async () => {
    ctx.loginAs(null)
    process.env.BAWOS_API_KEY_ORG_IDS = ORG_B
    await untouched(asOrg(ORG_A), 403, /no está habilitada/)
  })

  it('sin BAWOS_API_KEY_ORG_IDS la API key no actúa sobre ninguna org → 403 (cerrado por defecto)', async () => {
    ctx.loginAs(null)
    delete process.env.BAWOS_API_KEY_ORG_IDS
    await untouched(asOrg(ORG_A), 403, /no está habilitada/)
    process.env.BAWOS_API_KEY_ORG_IDS = ''
    await untouched(asOrg(ORG_A), 403, /no está habilitada/)
  })
}

/** JSON de una respuesta, comprobando de paso que no trae nada de la org B. */
export async function jsonWithoutB(res: Response): Promise<{ success: boolean; data: any; error?: string }> {
  const text = await res.text()
  expect(text).not.toMatch(B_DATA)
  return JSON.parse(text)
}
