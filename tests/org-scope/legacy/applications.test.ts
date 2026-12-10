// BAW-2 (#194) · /api/applications y /api/applications/[id]. Rutas de la UI con
// sesión (cualquier miembro). La unidad de una aplicación queda aislada por org:
// el POST valida `unit_id`, y las lecturas traen la unidad con su propio filtro
// de org (sin embed). Org A no lee ni escribe lo de org B.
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
  jsonWithoutB,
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

import * as applicationsRoute from '@/app/api/applications/route'
import * as applicationRoute from '@/app/api/applications/[id]/route'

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

const list = (query = '', init = {}) =>
  applicationsRoute.GET(buildRequest('GET', `/api/applications${query}`, init))
const create = (body: unknown, init = {}) =>
  applicationsRoute.POST(buildRequest('POST', '/api/applications', { body, ...init }))
const getOne = (id: string, init = {}) =>
  applicationRoute.GET(buildRequest('GET', `/api/applications/${id}`, init), { params: Promise.resolve({ id }) })
const patchOne = (id: string, body: unknown, init = {}) =>
  applicationRoute.PATCH(buildRequest('PATCH', `/api/applications/${id}`, { body, ...init }), {
    params: Promise.resolve({ id }),
  })
const app = (id: string) => tables.tenant_applications.find((a) => a.id === id)!
type AppOut = { id: string; unit: null | Record<string, unknown> }

describe('quién puede', () => {
  const calls: [string, () => Promise<Response>][] = [
    ['GET /api/applications', () => list()],
    ['POST /api/applications', () => create({ unit_id: 'unit-a' })],
    ['GET /api/applications/[id]', () => getOne('app-a')],
    ['PATCH /api/applications/[id]', () => patchOne('app-a', { notes: 'x' })],
  ]

  it.each(calls)('%s sin sesión → 401 y nada cambia', async (_name, call) => {
    loginAs(null)
    const before = snapshot(tables)
    expect((await call()).status).toBe(401)
    expect(tables).toEqual(before)
  })

  it.each(calls)('%s con membresía revocada → 401', async (_name, call) => {
    loginAs('u-revoked-a')
    const before = snapshot(tables)
    expect((await call()).status).toBe(401)
    expect(tables).toEqual(before)
  })

  it('la API key con org explícita no abre estas rutas (son de sesión)', async () => {
    loginAs(null)
    const before = snapshot(tables)
    expect((await list('', asOrg(ORG_A))).status).toBe(401)
    expect((await create({ unit_id: 'unit-a' }, asOrg(ORG_A))).status).toBe(401)
    expect((await getOne('app-a', asOrg(ORG_A))).status).toBe(401)
    expect((await patchOne('app-a', { notes: 'x' }, asOrg(ORG_A))).status).toBe(401)
    expect(tables).toEqual(before)
  })
})

describe('GET /api/applications', () => {
  beforeEach(() => loginAs('u-viewer-a'))

  it('org A solo ve sus aplicaciones, con su unidad (id, number, floor, type)', async () => {
    const json = await jsonWithoutB(await list())
    const rows = json.data as AppOut[]
    expect(rows.map((a) => a.id).sort()).toEqual(['app-a', 'app-a-xunit'])
    expect(rows.find((a) => a.id === 'app-a')!.unit).toEqual({ id: 'unit-a', number: 'A-101', floor: 1, type: 'LTR' })
  })

  it('aplicación propia ligada a una unidad de otra org: la unidad llega en null', async () => {
    const json = await jsonWithoutB(await list())
    expect((json.data as AppOut[]).find((a) => a.id === 'app-a-xunit')!.unit).toBeNull()
  })

  it('filtrar por una unidad ajena no trae aplicaciones ni datos de esa org', async () => {
    const json = await jsonWithoutB(await list('?unit_id=unit-b'))
    expect((json.data as AppOut[]).map((a) => a.id)).toEqual(['app-a-xunit'])
    expect(json.data[0].unit).toBeNull()
  })

  it('la unidad se lee con su propio filtro de org, sin embed', async () => {
    tracked.queries.length = 0
    await list()
    const appsQuery = tracked.queries.find((q) => q.table === 'tenant_applications')!
    expect(appsQuery.columns).toBe('*')
    const unitsQuery = tracked.queries.find((q) => q.table === 'units')!
    expect(unitsQuery.eq).toContainEqual(['org_id', ORG_A])
  })

  it('la cookie de org activa decide: con B activa se ve lo de B', async () => {
    loginAs('u-multi', ORG_B)
    const b = await (await list()).json()
    expect((b.data as AppOut[]).map((a) => a.id)).toEqual(['app-b'])
    expect(b.data[0].unit.id).toBe('unit-b')
  })
})

describe('POST /api/applications', () => {
  beforeEach(() => loginAs('u-operator-a'))

  it('unidad propia → se crea en la org del caller', async () => {
    // contract_type admite A–E (CHECK de 20260404050000_tenant_intake.sql).
    const res = await create({ unit_id: 'unit-a2', contract_type: 'A' })
    expect(res.status).toBe(200)
    expect(tables.tenant_applications.at(-1)).toMatchObject({ org_id: ORG_A, unit_id: 'unit-a2', contract_type: 'A' })
  })

  it('sin unidad → se crea con unit_id null (el formulario manda vacío; aquí \'\' sigue siendo «sin unidad»)', async () => {
    for (const body of [{}, { unit_id: null }, { unit_id: '' }]) {
      const res = await create(body)
      expect(res.status).toBe(200)
      expect(tables.tenant_applications.at(-1)).toMatchObject({ org_id: ORG_A, unit_id: null })
    }
  })

  it.each([[0], [false], [{}], [['unit-a']], ['   ']])(
    'unit_id %j no es un id: 400 y no se crea (ya no se guarda como «sin unidad»)',
    async (unit_id) => {
      const before = snapshot(tables)
      const res = await create({ unit_id })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatch(/unit_id inválido/)
      expect(tables).toEqual(before)
    },
  )

  it('unidad de OTRA org → 404 y no se crea la aplicación', async () => {
    const before = snapshot(tables)
    const res = await create({ unit_id: 'unit-b' })
    expect(res.status).toBe(404)
    expect((await jsonWithoutB(res)).error).toMatch(/unit_id/)
    expect(tables).toEqual(before)
  })

  it('unidad inexistente → la misma respuesta que una ajena', async () => {
    const foreign = await create({ unit_id: 'unit-b' })
    const missing = await create({ unit_id: 'no-existe' })
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe(await foreign.text())
  })

  it('org_id / id del body no cambian la org ni el id', async () => {
    await create({ unit_id: 'unit-a', org_id: ORG_B, id: 'app-b' })
    expect(tables.tenant_applications.at(-1)).toMatchObject({ id: 'new-tenant_applications', org_id: ORG_A })
    expect(app('app-b').org_id).toBe(ORG_B)
  })

  it('si falla la lectura de la unidad → 500 y no se crea nada (no un 404)', async () => {
    const before = snapshot(tables)
    tracked.failSelects.add('units')
    const res = await create({ unit_id: 'unit-a' })
    expect(res.status).toBe(500)
    expect(tables).toEqual(before)
  })

  it('unit_id con formato inválido (22P02) → 400 y no se crea nada', async () => {
    const before = snapshot(tables)
    tracked.failSelects.add('units')
    tracked.failCode = '22P02'
    const res = await create({ unit_id: 'no-es-uuid' })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })
})

describe('GET /api/applications/[id]', () => {
  beforeEach(() => loginAs('u-viewer-a'))

  it('aplicación propia → 200 con su unidad', async () => {
    const json = await jsonWithoutB(await getOne('app-a'))
    expect(json.data).toMatchObject({ id: 'app-a', unit: { id: 'unit-a', number: 'A-101' } })
  })

  it('aplicación de otra org → 404, igual que una inexistente', async () => {
    const foreign = await getOne('app-b')
    const missing = await getOne('no-existe')
    expect(foreign.status).toBe(404)
    expect(await jsonWithoutB(foreign)).toEqual(await missing.json())
  })

  it('aplicación propia ligada a una unidad ajena → 200 con unit null', async () => {
    const json = await jsonWithoutB(await getOne('app-a-xunit'))
    expect(json.data).toMatchObject({ id: 'app-a-xunit', unit: null })
  })

  it('id mal formado (22P02) → 404; otro error de lectura → 500', async () => {
    tracked.failSelects.add('tenant_applications')
    tracked.failCode = '22P02'
    expect((await getOne('no-es-uuid')).status).toBe(404)
    tracked.failCode = undefined
    expect((await getOne('app-a')).status).toBe(500)
  })
})

describe('PATCH /api/applications/[id]', () => {
  beforeEach(() => loginAs('u-operator-a'))

  it('aplicación propia → se actualiza y responde con su unidad', async () => {
    const res = await patchOne('app-a', { status: 'approved', notes: 'ok' })
    expect(res.status).toBe(200)
    const json = await jsonWithoutB(res)
    expect(json.data.unit).toEqual({ id: 'unit-a', number: 'A-101', floor: 1, type: 'LTR' })
    expect(app('app-a')).toMatchObject({ status: 'approved', notes: 'ok', reviewed_by: 'u-operator-a' })
  })

  it('aplicación de otra org → 404 e intacta', async () => {
    const before = snapshot(tables)
    const res = await patchOne('app-b', { status: 'rejected', notes: 'x' })
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it('aplicación propia ligada a una unidad ajena → se actualiza, la unidad llega en null', async () => {
    const res = await patchOne('app-a-xunit', { notes: 'ok' })
    expect(res.status).toBe(200)
    expect((await jsonWithoutB(res)).data.unit).toBeNull()
  })

  it('unit_id / org_id del body no se aplican (lista blanca: status y notes)', async () => {
    await patchOne('app-a', { notes: 'ok', unit_id: 'unit-b', org_id: ORG_B })
    expect(app('app-a')).toMatchObject({ unit_id: 'unit-a', org_id: ORG_A, notes: 'ok' })
  })

  it('la lectura previa y el update filtran, los dos, por la org del caller', async () => {
    tracked.queries.length = 0
    expect((await patchOne('app-a', { notes: 'ok' })).status).toBe(200)
    const onApps = tracked.queries.filter((q) => q.table === 'tenant_applications')
    expect(onApps.map((q) => q.op)).toEqual(['select', 'update'])
    for (const q of onApps) expect(q.eq).toContainEqual(['org_id', ORG_A])
  })

  it('si otro escritor cambia la unidad entre la lectura y el update, no se devuelve la unidad anterior', async () => {
    tracked.beforeExecute = (q) => {
      if (q.table === 'tenant_applications' && q.op === 'update') {
        tracked.beforeExecute = undefined
        app('app-a').unit_id = 'unit-a2'
      }
    }
    const res = await patchOne('app-a', { notes: 'ok' })
    expect(res.status).toBe(200)
    const json = await jsonWithoutB(res)
    expect(json.data.unit_id).toBe('unit-a2')
    expect(json.data.unit).toBeNull()
  })

  it('tras el update no hay ninguna lectura', async () => {
    tracked.queries.length = 0
    expect((await patchOne('app-a', { notes: 'ok' })).status).toBe(200)
    const updateAt = tracked.queries.findIndex((q) => q.table === 'tenant_applications' && q.op === 'update')
    expect(updateAt).toBeGreaterThan(-1)
    expect(tracked.queries.slice(updateAt + 1)).toEqual([])
  })

  it('si falla la lectura previa → 500 y no se actualiza', async () => {
    for (const table of ['tenant_applications', 'units']) {
      const before = snapshot(tables)
      tracked.failSelects.clear()
      tracked.failSelects.add(table)
      expect((await patchOne('app-a', { notes: 'ok' })).status).toBe(500)
      expect(tables).toEqual(before)
    }
  })
})
