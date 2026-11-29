// BAW-2 (#72) · Grupo 6: gastos y accesorios — /api/gastos, /api/ancillary-assets
// y /api/ancillary-charges. GET y POST: solo integración (API key + org
// explícita). DELETE de gastos y de cargos: sesión de miembro (la UI) o
// integración. Org A no lee ni escribe lo de org B.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  ORG_A,
  ORG_B,
  LEGACY_KEY,
  KEY_ORGS,
  seedTables,
  buildRequest,
  asOrg,
  snapshot,
  integrationGuards,
  readFailureGuards,
  jsonWithoutB,
  type CallInit,
  trackedDb,
  type Tables,
  type Tracked,
} from './fixtures'

const h = vi.hoisted(() => ({
  user: null as null | { id: string },
  cookies: {} as Record<string, string>,
  db: null as unknown,
}))

vi.mock('next/headers', () => ({
  cookies: () => ({
    get: (name: string) => (name in h.cookies ? { name, value: h.cookies[name] } : undefined),
    getAll: () => Object.entries(h.cookies).map(([name, value]) => ({ name, value })),
    set: () => {},
  }),
}))
vi.mock('@/lib/supabase-server', () => ({
  createSupabaseServer: () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}))
vi.mock('@/lib/api-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-auth')>()),
  createServiceClient: () => h.db,
}))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => h.db }))

import * as gastosRoute from '@/app/api/gastos/route'
import * as assetsRoute from '@/app/api/ancillary-assets/route'
import * as chargesRoute from '@/app/api/ancillary-charges/route'

let tables: Tables
let tracked: Tracked

function loginAs(id: string | null, activeOrg?: string) {
  h.user = id ? { id } : null
  h.cookies = activeOrg ? { baw_active_org_id: activeOrg } : {}
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.BAWOS_API_KEY = LEGACY_KEY
  process.env.BAWOS_API_KEY_ORG_IDS = KEY_ORGS
  loginAs(null)
  tables = seedTables()
  tracked = trackedDb(tables)
  h.db = tracked.db
})

const guardCtx = (call: (init: CallInit) => Promise<Response>, acceptsSession = false) => ({
  call,
  tables: () => tables,
  db: () => tracked,
  loginAs,
  acceptsSession,
})
const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort()
const tableIds = (table: string) => tables[table].map((r) => r.id as string).sort()

describe('GET /api/gastos', () => {
  const call = (init: CallInit) => gastosRoute.GET(buildRequest('GET', '/api/gastos?year=2026&month=11', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus gastos; org B los suyos', async () => {
    expect(ids((await jsonWithoutB(await call(asOrg(ORG_A)))).data)).toEqual(['exp-a'])
    expect(ids((await (await call(asOrg(ORG_B))).json()).data)).toEqual(['exp-b'])
  })
})

describe('POST /api/gastos', () => {
  const valid = { category: 'luz', amount: 250, expense_date: '2026-11-10', unit_id: 'unit-a' }
  const call = (init: CallInit) => gastosRoute.POST(buildRequest('POST', '/api/gastos', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['units'], { refTables: ['units'] })

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      category: 'luz', scope: 'unit', unit_id: 'unit-a', amount: 250, expense_date: '2026-11-10',
      provider: 'CFE', reference: 'F-1', notes: 'n',
    }
    const res = await call({ ...asOrg(ORG_A), body: all })
    expect(res.status).toBe(200)
    expect(tables.expenses.at(-1)).toEqual({ id: 'new-expenses', ...all, org_id: ORG_A })
  })

  it('crea el gasto en la org pedida', async () => {
    expect((await call(asOrg(ORG_A))).status).toBe(200)
    expect(tables.expenses.at(-1)).toEqual({ id: 'new-expenses', ...valid, org_id: ORG_A })
  })

  it('unit_id de otra org → 404 y no se crea', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, unit_id: 'unit-b' } })
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
  })

  it.each([
    ['id', 'exp-b'],
    ['created_at', '2020-01-01'],
    ['provider_id', 'x'],
    ['organization_id', ORG_B],
  ])('campo fuera de la lista blanca (%s) → 400 y no se inserta', async (field, value) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: value } })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })
})

describe.each([
  ['/api/gastos', gastosRoute, 'expenses', 'exp-a', 'exp-b', 'expense.deleted'],
  ['/api/ancillary-charges', chargesRoute, 'ancillary_charges', 'chg-a', 'chg-b', 'ancillary_charge.deleted'],
] as const)('DELETE %s (UI con sesión + integración)', (path, route, table, ownId, foreignId, eventType) => {
  const del = (id: string) => (init: CallInit) => route.DELETE(buildRequest('DELETE', `${path}?id=${id}`, init))
  integrationGuards(guardCtx(del(ownId), true))

  it('sesión de miembro de A: borra su fila y el evento cae en A', async () => {
    loginAs('u-operator-a')
    const res = await del(ownId)({})
    expect(res.status).toBe(200)
    expect(tableIds(table)).not.toContain(ownId)
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: eventType })
  })

  it('sesión de miembro de A: fila de B → 404, intacta y sin evento', async () => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    const res = await del(foreignId)({})
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it('sesión de A mandando x-baw-org-id / ?org= de B: se ignoran, sigue acotado a A', async () => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    const res = await del(foreignId)({ headers: { 'x-baw-org-id': ORG_B, 'x-org-id': ORG_B }, query: 'org=org-b' })
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
  })

  it('cookie de org activa hacia una org sin membresía: no la selecciona', async () => {
    loginAs('u-owner-a', ORG_B)
    const before = snapshot(tables)
    expect((await del(foreignId)({})).status).toBe(404)
    expect(tables).toEqual(before)
  })

  it('usuario de dos orgs con B activa: borra lo de B, no alcanza lo de A', async () => {
    loginAs('u-multi', ORG_B)
    expect((await del(ownId)({})).status).toBe(404)
    expect((await del(foreignId)({})).status).toBe(200)
    expect(tableIds(table)).toContain(ownId)
    expect(tableIds(table)).not.toContain(foreignId)
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_B, event_type: eventType })
  })

  it('membresía revocada → 401 e intacta', async () => {
    loginAs('u-revoked-a')
    const before = snapshot(tables)
    expect((await del(ownId)({})).status).toBe(401)
    expect(tables).toEqual(before)
  })

  it('API key + org A: borra lo de A; con org A no alcanza lo de B', async () => {
    const before = snapshot(tables)
    const foreign = await del(foreignId)(asOrg(ORG_A))
    expect(foreign.status).toBe(404)
    expect(tables).toEqual(before)
    expect((await del(ownId)(asOrg(ORG_A))).status).toBe(200)
    expect(tableIds(table)).not.toContain(ownId)
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: eventType })
  })

  it('API key válida + sesión de A, sin org explícita → 400 (la llave no hereda la org de la sesión)', async () => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    expect((await del(ownId)({ key: LEGACY_KEY })).status).toBe(400)
    expect(tables).toEqual(before)
  })
})

describe('GET /api/ancillary-assets', () => {
  const call = (init: CallInit) => assetsRoute.GET(buildRequest('GET', '/api/ancillary-assets', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus activos, con su edificio', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(ids(json.data)).toEqual(['asset-a', 'asset-a-xbld'])
    expect(json.data.find((a: { id: string }) => a.id === 'asset-a').building.id).toBe('bld-a')
  })

  it('activo propio que apunta a un edificio de otra org: el edificio llega en null', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(json.data.find((a: { id: string }) => a.id === 'asset-a-xbld').building).toBeNull()
  })
})

describe('POST /api/ancillary-assets', () => {
  const valid = { label: 'Antena', kind: 'antenna', building_id: 'bld-a' }
  const call = (init: CallInit) =>
    assetsRoute.POST(buildRequest('POST', '/api/ancillary-assets', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['buildings'], { refTables: ['buildings'] })

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = { building_id: 'bld-a', kind: 'antenna', label: 'Antena', ownership: 'own', status: 'active', notes: 'n' }
    const res = await call({ ...asOrg(ORG_A), body: all })
    expect(res.status).toBe(200)
    expect(tables.ancillary_assets.at(-1)).toEqual({ id: 'new-ancillary_assets', ...all, org_id: ORG_A })
  })

  it('crea el activo en la org pedida y el evento en ESA org', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.ancillary_assets.at(-1)).toEqual({ id: 'new-ancillary_assets', ...valid, org_id: ORG_A })
    expect((await jsonWithoutB(res)).data.building.id).toBe('bld-a')
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: 'ancillary_asset.created' })
  })

  it('building_id de otra org → 404, sin activo ni evento', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, building_id: 'bld-b' } })
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
  })

  it.each([['id', 'asset-b'], ['created_at', '2020-01-01'], ['organization_id', ORG_B]])(
    'campo fuera de la lista blanca (%s) → 400 y no se inserta',
    async (field, value) => {
      const before = snapshot(tables)
      const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: value } })
      expect(res.status).toBe(400)
      expect(tables).toEqual(before)
    },
  )
})

describe('GET /api/ancillary-charges', () => {
  const call = (init: CallInit) => chargesRoute.GET(buildRequest('GET', '/api/ancillary-charges', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus cargos, con contrato (unidad, ocupante) y activo propios', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(ids(json.data)).toEqual(['chg-a', 'chg-a-x'])
    const own = json.data.find((c: { id: string }) => c.id === 'chg-a')
    expect(own.contract).toMatchObject({ id: 'ct-a', unit: { id: 'unit-a' }, occupant: { id: 'occ-a' } })
    expect(own.asset.id).toBe('asset-a')
  })

  it('cargo propio que apunta a contrato y activo de otra org: ambos llegan en null', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    const cross = json.data.find((c: { id: string }) => c.id === 'chg-a-x')
    expect(cross.contract).toBeNull()
    expect(cross.asset).toBeNull()
  })
})

describe('POST /api/ancillary-charges', () => {
  const valid = { contract_id: 'ct-a', kind: 'parking', amount: 800, asset_id: 'asset-a', unit_id: 'unit-a', building_id: 'bld-a' }
  const call = (init: CallInit) =>
    chargesRoute.POST(buildRequest('POST', '/api/ancillary-charges', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['contracts', 'ancillary_assets', 'buildings', 'units', 'occupants'], {
    refTables: ['contracts', 'ancillary_assets', 'buildings', 'units'],
  })

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      contract_id: 'ct-a', asset_id: 'asset-a', building_id: 'bld-a', unit_id: 'unit-a', kind: 'parking',
      description: 'd', amount: 800, cadence: 'monthly', billing_day: 5, quantity: 1,
      effective_from: '2026-12-01', effective_to: '2027-11-30', status: 'active', notes: 'n',
    }
    const res = await call({ ...asOrg(ORG_A), body: all })
    expect(res.status).toBe(200)
    expect(tables.ancillary_charges.at(-1)).toEqual({ id: 'new-ancillary_charges', ...all, org_id: ORG_A })
  })

  it('tras el insert no hay ninguna lectura', async () => {
    tracked.queries.length = 0
    expect((await call(asOrg(ORG_A))).status).toBe(200)
    const insertAt = tracked.queries.findIndex((q) => q.table === 'ancillary_charges' && q.op === 'insert')
    expect(tracked.queries.slice(insertAt + 1).filter((q) => q.op === 'select')).toEqual([])
  })

  it('crea el cargo en la org pedida y el evento en ESA org', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.ancillary_charges.at(-1)).toEqual({ id: 'new-ancillary_charges', ...valid, org_id: ORG_A })
    await jsonWithoutB(res)
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: 'ancillary_charge.created' })
  })

  it.each([
    ['contract_id', 'ct-b'],
    ['asset_id', 'asset-b'],
    ['building_id', 'bld-b'],
    ['unit_id', 'unit-b'],
  ])('%s de otra org → 404, sin cargo ni evento', async (field, foreignId) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: foreignId } })
    expect(res.status).toBe(404)
    expect((await res.json()).error).toContain(field)
    expect(tables).toEqual(before)
  })

  it.each([['id', 'chg-b'], ['created_at', '2020-01-01'], ['organization_id', ORG_B]])(
    'campo fuera de la lista blanca (%s) → 400 y no se inserta',
    async (field, value) => {
      const before = snapshot(tables)
      const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: value } })
      expect(res.status).toBe(400)
      expect(tables).toEqual(before)
    },
  )

  it('faltan contract_id, kind o amount → 400', async () => {
    for (const missing of ['contract_id', 'kind', 'amount']) {
      const body: Record<string, unknown> = { ...valid }
      delete body[missing]
      expect((await call({ ...asOrg(ORG_A), body })).status).toBe(400)
    }
  })
})

describe('DELETE /api/ancillary-assets sigue en sesión owner/admin (#166)', () => {
  it('la API key con org explícita no lo abre', async () => {
    const before = snapshot(tables)
    const res = await assetsRoute.DELETE(buildRequest('DELETE', '/api/ancillary-assets?id=asset-a', asOrg(ORG_A)))
    expect(res.status).toBe(401)
    expect(tables).toEqual(before)
  })
})
