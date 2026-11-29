// BAW-2 (#72) · Grupo 1: inventario — GET /api/health, /api/units y
// /api/units/[id]. Solo integración: API key + org explícita. Org A no lee ni
// escribe lo de org B.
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
  refFormatGuards,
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

import * as healthRoute from '@/app/api/health/route'
import * as unitsRoute from '@/app/api/units/route'
import * as unitRoute from '@/app/api/units/[id]/route'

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

const guardCtx = (call: (init: CallInit) => Promise<Response>) => ({ call, tables: () => tables, db: () => tracked, loginAs })
const unitById = (id: string) => tables.units.find((u) => u.id === id)

describe('GET /api/health', () => {
  const call = (init: CallInit) => healthRoute.GET(buildRequest('GET', '/api/health', init))
  integrationGuards(guardCtx(call))

  it('reporta la org pedida y SUS conteos', async () => {
    const a = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(a.data).toEqual({ status: 'ok', org: ORG_A, units: 2, contracts: 2 })
    const b = await (await call(asOrg(ORG_B))).json()
    expect(b.data).toEqual({ status: 'ok', org: ORG_B, units: 1, contracts: 1 })
  })
})

describe('GET /api/units', () => {
  const call = (init: CallInit) => unitsRoute.GET(buildRequest('GET', '/api/units', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus unidades', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(json.data.map((u: { id: string }) => u.id).sort()).toEqual(['unit-a', 'unit-a2'])
  })

  it('los filtros no amplían la org', async () => {
    const json = await jsonWithoutB(await call({ ...asOrg(ORG_A), query: 'status=occupied&type=LTR' }))
    expect(json.data.map((u: { id: string }) => u.id)).toEqual(['unit-a'])
  })

  it('org B ve lo suyo: el mismo proceso atiende a las dos sin mezclarlas', async () => {
    await call(asOrg(ORG_A))
    const b = await (await call(asOrg(ORG_B))).json()
    expect(b.data.map((u: { id: string }) => u.id)).toEqual(['unit-b'])
    const a = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(a.data).toHaveLength(2)
  })
})

describe('POST /api/units', () => {
  const valid = { number: 'A-103', type: 'LTR', floor: 1, building_id: 'bld-a' }
  const call = (init: CallInit) =>
    unitsRoute.POST(buildRequest('POST', '/api/units', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['buildings'], { refTables: ['buildings'] })
  refFormatGuards(guardCtx(call), ['building_id'])

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      number: 'A-200', floor: 2, type: 'LTR', status: 'available', area_m2: 60, bedrooms: 2, bathrooms: 1,
      amenities: ['wifi'], notes: 'n', title: 't', description_short: 'ds', description_long: 'dl',
      building_id: 'bld-a', parking_included: 1,
    }
    const res = await call({ ...asOrg(ORG_A), body: all })
    expect(res.status).toBe(200)
    expect(tables.units.at(-1)).toEqual({ id: 'new-units', ...all, org_id: ORG_A })
  })

  it('crea la unidad en la org pedida, con los campos de la lista blanca', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.units.at(-1)).toEqual({ id: 'new-units', ...valid, org_id: ORG_A })
  })

  it('org por body (org_id) también vale, y no se guarda como columna extra', async () => {
    const res = await call({ key: LEGACY_KEY, body: { ...valid, org_id: ORG_A } })
    expect(res.status).toBe(200)
    expect(tables.units.at(-1)).toEqual({ id: 'new-units', ...valid, org_id: ORG_A })
  })

  it('header de A + body.org_id de B → 400: no se escribe en ninguna', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, org_id: ORG_B } })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })

  it.each([
    ['id', 'unit-b'],
    ['created_at', '2020-01-01'],
    ['archived_at', '2020-01-01'],
    ['organization_id', ORG_B],
    ['is_publicly_bookable', true],
    ['base_rate_mxn', 1],
    ['slug', 'x'],
  ])('campo fuera de la lista blanca (%s) → 400 y no se inserta', async (field, value) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: value } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain(field)
    expect(tables).toEqual(before)
  })

  it('building_id de otra org → 404 y no se inserta', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, building_id: 'bld-b' } })
    expect(res.status).toBe(404)
    expect((await res.json()).error).toMatch(/building_id/)
    expect(tables).toEqual(before)
  })
})

describe('GET /api/units/[id]', () => {
  const callId = (id: string) => (init: CallInit) =>
    unitRoute.GET(buildRequest('GET', `/api/units/${id}`, init), { params: { id } })
  integrationGuards(guardCtx(callId('unit-a')))

  it('unidad propia → 200', async () => {
    const json = await jsonWithoutB(await callId('unit-a')(asOrg(ORG_A)))
    expect(json.data.id).toBe('unit-a')
  })

  it('unidad de otra org → 404, igual que una inexistente', async () => {
    const foreign = await callId('unit-b')(asOrg(ORG_A))
    const missing = await callId('nope')(asOrg(ORG_A))
    expect(foreign.status).toBe(404)
    expect(await jsonWithoutB(foreign)).toEqual(await missing.json())
  })
})

describe('PATCH /api/units/[id]', () => {
  const callId = (id: string, body: unknown = { status: 'maintenance' }) => (init: CallInit) =>
    unitRoute.PATCH(buildRequest('PATCH', `/api/units/${id}`, { body, ...init }), { params: { id } })
  integrationGuards(guardCtx(callId('unit-a')))
  readFailureGuards(guardCtx(callId('unit-a', { building_id: 'bld-a' })), ['buildings'], { refTables: ['buildings'] })
  refFormatGuards(guardCtx(callId('unit-a')), ['building_id'])

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      number: 'A-200', floor: 2, type: 'STR', status: 'available', area_m2: 60, bedrooms: 2, bathrooms: 1,
      amenities: ['wifi'], notes: 'n', title: 't', description_short: 'ds', description_long: 'dl',
      building_id: 'bld-a', parking_included: 1,
    }
    const res = await callId('unit-a', all)(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(unitById('unit-a')).toEqual({ id: 'unit-a', org_id: ORG_A, ...all })
  })

  it('unidad propia → se actualiza', async () => {
    const res = await callId('unit-a')(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(unitById('unit-a')!.status).toBe('maintenance')
  })

  it('unidad de otra org → 404 e intacta', async () => {
    const before = snapshot(tables)
    const res = await callId('unit-b')(asOrg(ORG_A))
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it.each([
    ['org_id', ORG_B, 400],
    ['organization_id', ORG_B, 400],
    ['archived_at', '2026-01-01', 400],
    ['is_publicly_bookable', true, 400],
  ])('no deja mover la unidad de org ni tocar %s', async (field, value, status) => {
    const before = snapshot(tables)
    const res = await callId('unit-a', { status: 'maintenance', [field]: value })(asOrg(ORG_A))
    expect(res.status).toBe(status)
    expect(tables).toEqual(before)
  })

  it('un id en el body no cambia el id de la unidad (manda la ruta)', async () => {
    const res = await callId('unit-a', { status: 'maintenance', id: 'unit-b' })(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.units.map((u) => u.id).sort()).toEqual(['unit-a', 'unit-a2', 'unit-b'])
    expect(unitById('unit-a')!.status).toBe('maintenance')
    expect(unitById('unit-b')!.status).toBe('occupied')
  })

  it('building_id de otra org → 404 e intacta', async () => {
    const before = snapshot(tables)
    const res = await callId('unit-a', { building_id: 'bld-b' })(asOrg(ORG_A))
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
  })

  it('body vacío → 400', async () => {
    expect((await callId('unit-a', {})(asOrg(ORG_A))).status).toBe(400)
  })
})
