// BAW-2 (#72) · Grupo 4: reservas — GET/POST/PATCH /api/reservations y
// PATCH /api/reservations/[id]. Solo integración: API key + org explícita.
// La columna de org de `reservations` es `organization_id`. Org A no lee ni
// escribe lo de org B.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { makeFakeSupabase } from '../../helpers/fake-supabase'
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
  jsonWithoutB,
  type CallInit,
  type Tables,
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

import * as reservationsRoute from '@/app/api/reservations/route'
import * as reservationRoute from '@/app/api/reservations/[id]/route'

let tables: Tables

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
  h.db = makeFakeSupabase(tables)
})

const guardCtx = (call: (init: CallInit) => Promise<Response>) => ({ call, tables: () => tables, loginAs })
const byId = (id: string) => tables.reservations.find((r) => r.id === id)!
type ReservationOut = { id: string; unit: { id: string } | null }

describe('esquema: reservations usa organization_id, no org_id', () => {
  const dir = path.resolve(__dirname, '../../../supabase/migrations')
  const sql = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => readFileSync(path.join(dir, f), 'utf8'))

  it('la tabla se crea con organization_id', () => {
    const create = sql.find((s) => /CREATE TABLE reservations \(/.test(s))!
    expect(create).toMatch(/organization_id uuid REFERENCES organizations\(id\)/)
    expect(create.slice(create.indexOf('CREATE TABLE reservations'), create.indexOf(');'))).not.toMatch(/\borg_id\b/)
  })

  it('ninguna migración le agrega org_id', () => {
    for (const s of sql) {
      const alters = s.match(/ALTER TABLE\s+(?:IF EXISTS\s+)?(?:public\.)?reservations\b[^;]*;/gi) ?? []
      for (const a of alters) expect(a).not.toMatch(/ADD COLUMN\s+(?:IF NOT EXISTS\s+)?org_id\b/i)
    }
  })
})

describe('GET /api/reservations', () => {
  const call = (init: CallInit) => reservationsRoute.GET(buildRequest('GET', '/api/reservations', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus reservas, con su unidad', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    const rows = json.data as ReservationOut[]
    expect(rows.map((r) => r.id).sort()).toEqual(['res-a', 'res-a-xunit'])
    expect(rows.find((r) => r.id === 'res-a')!.unit?.id).toBe('unit-a')
  })

  it('reserva propia sobre una unidad de otra org: la unidad llega en null', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect((json.data as ReservationOut[]).find((r) => r.id === 'res-a-xunit')!.unit).toBeNull()
  })

  it('filtrar por una unidad de otra org no saca reservas de esa org', async () => {
    const json = await jsonWithoutB(await call({ ...asOrg(ORG_A), query: 'unit_id=unit-b' }))
    expect((json.data as ReservationOut[]).map((r) => r.id)).toEqual(['res-a-xunit'])
  })

  it('org B ve lo suyo', async () => {
    const b = await (await call(asOrg(ORG_B))).json()
    expect((b.data as ReservationOut[]).map((r) => r.id)).toEqual(['res-b'])
  })
})

describe('POST /api/reservations', () => {
  const valid = {
    unit_id: 'unit-a2',
    guest_name: 'Nueva',
    check_in: '2027-01-10',
    check_out: '2027-01-12',
    mode: 'full',
    price_per_night: 1000,
    total_price: 2000,
  }
  const call = (init: CallInit) =>
    reservationsRoute.POST(buildRequest('POST', '/api/reservations', { body: valid, ...init }))
  integrationGuards(guardCtx(call))

  it('crea la reserva con organization_id de la org pedida', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    const created = tables.reservations.at(-1)!
    expect(created).toMatchObject({ id: 'new-reservations', organization_id: ORG_A, unit_id: 'unit-a2', guest_name: 'Nueva' })
    expect(created).not.toHaveProperty('org_id')
    expect((await jsonWithoutB(res)).data.unit.id).toBe('unit-a2')
  })

  it('unidad de otra org → 404 y no se crea', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, unit_id: 'unit-b' } })
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it('organization_id / id del body no llegan a la fila', async () => {
    await call({ ...asOrg(ORG_A), body: { ...valid, organization_id: ORG_B, id: 'res-b', guest_token: 'x' } })
    const created = tables.reservations.at(-1)!
    expect(created).toMatchObject({ id: 'new-reservations', organization_id: ORG_A })
    expect(created).not.toHaveProperty('guest_token')
  })

  it('header de A + body.org_id de B → 400 y no se crea', async () => {
    const before = snapshot(tables)
    const res = await call({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A }, body: { ...valid, org_id: ORG_B } })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })
})

describe.each([
  [
    'PATCH /api/reservations (id en el body)',
    (id: string, updates: Record<string, unknown>) => (init: CallInit) =>
      reservationsRoute.PATCH(buildRequest('PATCH', '/api/reservations', { body: { id, ...updates }, ...init })),
  ],
  [
    'PATCH /api/reservations/[id]',
    (id: string, updates: Record<string, unknown>) => (init: CallInit) =>
      reservationRoute.PATCH(buildRequest('PATCH', `/api/reservations/${id}`, { body: updates, ...init }), {
        params: { id },
      }),
  ],
])('%s', (_name, patch) => {
  integrationGuards(guardCtx(patch('res-a', { status: 'cancelled' })))

  it('reserva propia → se actualiza', async () => {
    const res = await patch('res-a', { status: 'cancelled' })(asOrg(ORG_A))
    expect(res.status).toBe(200)
    await jsonWithoutB(res)
    expect(byId('res-a').status).toBe('cancelled')
  })

  it('reserva de otra org → 404 e intacta', async () => {
    const before = snapshot(tables)
    const res = await patch('res-b', { status: 'cancelled' })(asOrg(ORG_A))
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it.each([
    ['organization_id', ORG_B],
    ['guest_token', 'x'],
    ['stripe_checkout_session_id', 'cs_x'],
    ['hold_expires_at', '2030-01-01'],
    ['created_by_agent_id', 'alicia-ops'],
    ['created_at', '2020-01-01'],
  ])('campo fuera de la lista blanca (%s) → 400 e intacta', async (field, value) => {
    const before = snapshot(tables)
    const res = await patch('res-a', { status: 'cancelled', [field]: value })(asOrg(ORG_A))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain(field)
    expect(tables).toEqual(before)
  })

  it('mover la reserva a una unidad de otra org → 404 e intacta', async () => {
    const before = snapshot(tables)
    const res = await patch('res-a', { unit_id: 'unit-b' })(asOrg(ORG_A))
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
  })

  it('reserva propia sobre unidad ajena: se actualiza, la unidad llega en null', async () => {
    const res = await patch('res-a-xunit', { notes: 'ok' })(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect((await jsonWithoutB(res)).data.unit).toBeNull()
  })
})

describe('PATCH /api/reservations/[id]: el id del body no cambia la reserva', () => {
  it('manda la ruta', async () => {
    const res = await reservationRoute.PATCH(
      buildRequest('PATCH', '/api/reservations/res-a', { ...asOrg(ORG_A), body: { id: 'res-b', notes: 'ok' } }),
      { params: { id: 'res-a' } },
    )
    expect(res.status).toBe(200)
    expect(tables.reservations.map((r) => r.id).sort()).toEqual(['res-a', 'res-a-xunit', 'res-b'])
    expect(byId('res-a').notes).toBe('ok')
    expect(byId('res-b')).not.toHaveProperty('notes')
  })
})
