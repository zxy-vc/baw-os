// BAW-2 (#72) · Grupo 6: gastos y accesorios — /api/gastos, /api/ancillary-assets
// y /api/ancillary-charges. GET y POST: solo integración (API key + org
// explícita). DELETE de gastos y de cargos: sesión de miembro (la UI) o
// integración. Org A no lee ni escribe lo de org B.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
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

import * as gastosRoute from '@/app/api/gastos/route'
import * as assetsRoute from '@/app/api/ancillary-assets/route'
import * as chargesRoute from '@/app/api/ancillary-charges/route'
import { endAncillaryCharge } from '@/lib/ancillary-charges-client'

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
  refFormatGuards(guardCtx(call), ['unit_id'])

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

describe('#193 · DELETE /api/ancillary-charges ya no borra físicamente (UI con sesión + integración)', () => {
  const del = (id: string) => (init: CallInit) =>
    chargesRoute.DELETE(buildRequest('DELETE', `/api/ancillary-charges?id=${id}`, init))
  integrationGuards({ ...guardCtx(del('chg-a'), true), successStatus: 409 })

  beforeEach(() => {
    // Pagos generados a partir del cargo de A: uno propio y uno de OTRA org.
    // payments.ancillary_charge_id es ON DELETE SET NULL: un borrado los desligaba.
    tables.payments.push(
      { id: 'pay-a-from-chg', org_id: ORG_A, contract_id: 'ct-a', status: 'paid', amount: 300, due_date: '2026-11-05', ancillary_charge_id: 'chg-a' },
      { id: 'pay-b-from-chg-a', org_id: ORG_B, contract_id: 'ct-b', status: 'paid', amount: 300, due_date: '2026-11-05', ancillary_charge_id: 'chg-a' },
    )
  })

  it.each(['u-owner-a', 'u-admin-a', 'u-operator-a', 'u-viewer-a'])(
    'sesión %s: cargo propio → 409 con la alternativa, y ninguna tabla cambia',
    async (user) => {
      loginAs(user)
      const before = snapshot(tables)
      const res = await del('chg-a')({})
      expect(res.status).toBe(409)
      const json = await jsonWithoutB(res)
      expect(json.success).toBe(false)
      expect(json.error).toMatch(/Terminado o Inactivo/)
      expect(tables).toEqual(before)
    },
  )

  it('los pagos que apuntan al cargo conservan su vínculo (el propio y el de otra org)', async () => {
    loginAs('u-owner-a')
    await del('chg-a')({})
    await del('chg-a')(asOrg(ORG_A))
    expect(tables.payments.find((p) => p.id === 'pay-a-from-chg')!.ancillary_charge_id).toBe('chg-a')
    expect(tables.payments.find((p) => p.id === 'pay-b-from-chg-a')!.ancillary_charge_id).toBe('chg-a')
    expect(tableIds('ancillary_charges')).toContain('chg-a')
    expect(tables.webhook_events.some((e) => e.event_type === 'ancillary_charge.deleted')).toBe(false)
  })

  it('nunca se emite un DELETE (ni ninguna otra escritura) contra la base', async () => {
    loginAs('u-owner-a')
    tracked.queries.length = 0
    await del('chg-a')({})
    await del('chg-b')({})
    await del('chg-a')(asOrg(ORG_A))
    expect(tracked.queries.filter((q) => q.op !== 'select')).toEqual([])
  })

  it('cargo de otra org → 404, igual que uno inexistente, y nada cambia', async () => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    const foreign = await del('chg-b')({})
    const missing = await del('no-existe')({})
    expect(foreign.status).toBe(404)
    expect(await foreign.text()).toBe(await missing.text())
    expect(tables).toEqual(before)
  })

  it('usuario de dos orgs con B activa: el de A es 404 y el de B es 409', async () => {
    loginAs('u-multi', ORG_B)
    const before = snapshot(tables)
    expect((await del('chg-a')({})).status).toBe(404)
    expect((await del('chg-b')({})).status).toBe(409)
    expect(tables).toEqual(before)
  })

  it('membresía revocada → 401', async () => {
    loginAs('u-revoked-a')
    expect((await del('chg-a')({})).status).toBe(401)
  })

  it('API key + org A: propio 409, ajeno 404, nada cambia', async () => {
    const before = snapshot(tables)
    expect((await del('chg-a')(asOrg(ORG_A))).status).toBe(409)
    expect((await del('chg-b')(asOrg(ORG_A))).status).toBe(404)
    expect(tables).toEqual(before)
  })

  it('id mal formado (22P02) → 404; otro error de lectura → 500', async () => {
    loginAs('u-owner-a')
    tracked.failSelects.add('ancillary_charges')
    tracked.failCode = '22P02'
    expect((await del('no-es-uuid')({})).status).toBe(404)
    tracked.failCode = undefined
    expect((await del('chg-a')({})).status).toBe(500)
  })

  it('sin id → 400', async () => {
    loginAs('u-owner-a')
    const res = await chargesRoute.DELETE(buildRequest('DELETE', '/api/ancillary-charges', {}))
    expect(res.status).toBe(400)
  })
})

describe('#193 · PATCH /api/ancillary-charges: terminar un cargo pasa por el servidor', () => {
  const patch = (id: string, body: unknown = { status: 'ended' }) => (init: CallInit) =>
    chargesRoute.PATCH(buildRequest('PATCH', `/api/ancillary-charges?id=${id}`, { body, ...init }))
  const charge = (id: string) => tables.ancillary_charges.find((c) => c.id === id)!
  integrationGuards(guardCtx(patch('chg-a'), true))
  readFailureGuards(guardCtx(patch('chg-a'), true), ['ancillary_charges'])

  beforeEach(() => {
    for (const c of tables.ancillary_charges) c.status = 'active'
  })

  it.each(['u-owner-a', 'u-admin-a', 'u-operator-a', 'u-viewer-a'])(
    'sesión %s (miembro activo): termina su cargo y el evento cae en su org',
    async (user) => {
      loginAs(user)
      const res = await patch('chg-a')({})
      expect(res.status).toBe(200)
      expect((await jsonWithoutB(res)).data).toEqual({ id: 'chg-a', status: 'ended' })
      expect(charge('chg-a').status).toBe('ended')
      expect(tables.webhook_events.at(-1)).toMatchObject({
        org_id: ORG_A,
        event_type: 'ancillary_charge.status_changed',
        payload: { charge_id: 'chg-a', from: 'active', to: 'ended' },
      })
    },
  )

  it('membresía REVOCADA → 401 y el cargo sigue activo (la política RLS de la tabla no lo impedía)', async () => {
    loginAs('u-revoked-a')
    const before = snapshot(tables)
    expect((await patch('chg-a')({})).status).toBe(401)
    expect(tables).toEqual(before)
  })

  it('revocación entre abrir el diálogo y confirmar: la comprobación es al confirmar', async () => {
    loginAs('u-operator-a')
    // …el usuario abre el diálogo; mientras tanto le revocan la membresía…
    tables.org_members.find((m) => m.user_id === 'u-operator-a')!.is_active = false
    const before = snapshot(tables)
    expect((await patch('chg-a')({})).status).toBe(401)
    expect(tables).toEqual(before)
  })

  it('usuario de A y B con B activa: NO puede terminar un cargo de A (selección obsoleta) → 404', async () => {
    loginAs('u-multi', ORG_B)
    const before = snapshot(tables)
    const res = await patch('chg-a')({})
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
    // …y sí el de la org que tiene activa.
    expect((await patch('chg-b')({})).status).toBe(200)
    expect(charge('chg-b').status).toBe('ended')
    expect(charge('chg-a').status).toBe('active')
  })

  it('cargo de otra org → 404, igual que uno inexistente, y nada cambia', async () => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    const foreign = await patch('chg-b')({})
    const missing = await patch('no-existe')({})
    expect(foreign.status).toBe(404)
    expect(await foreign.text()).toBe(await missing.text())
    expect(tables).toEqual(before)
  })

  it('sesión de A mandando selectores de org de B: se ignoran', async () => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    const res = await patch('chg-b')({ headers: { 'x-baw-org-id': ORG_B }, query: `org_id=${ORG_B}` })
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
  })

  it('la lectura previa y el update filtran, los dos, por la org del caller', async () => {
    loginAs('u-owner-a')
    tracked.queries.length = 0
    await patch('chg-a')({})
    const onCharges = tracked.queries.filter((q) => q.table === 'ancillary_charges')
    expect(onCharges.map((q) => q.op)).toEqual(['select', 'update'])
    for (const q of onCharges) expect(q.eq).toContainEqual(['org_id', ORG_A])
  })

  it.each([
    ['ended', 200],
    ['inactive', 200],
    ['active', 400],
    ['deleted', 400],
    ['', 400],
    [null, 400],
    [7, 400],
  ])('status %j → %i (la ruta solo da de baja)', async (status, expected) => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    const res = await patch('chg-a', { status })({})
    expect(res.status).toBe(expected)
    if (expected === 200) expect(charge('chg-a').status).toBe(status)
    else expect(tables).toEqual(before)
  })

  it('NO reactiva: un cargo terminado o inactivo no vuelve a `active` por esta ruta (ni con la API key)', async () => {
    for (const from of ['ended', 'inactive']) {
      for (const c of tables.ancillary_charges) c.status = from
      const before = snapshot(tables)
      loginAs('u-owner-a')
      expect((await patch('chg-a', { status: 'active' })({})).status).toBe(400)
      expect((await patch('chg-a', { status: 'active' })(asOrg(ORG_A))).status).toBe(400)
      expect(tables).toEqual(before)
    }
  })

  it('cargo propio cuyo contrato es de OTRA org: se puede dar de baja, nunca reactivar (no volvería a cobrarse contra ese contrato)', async () => {
    loginAs('u-owner-a')
    expect(charge('chg-a-x').contract_id).toBe('ct-b')
    expect((await patch('chg-a-x', { status: 'ended' })({})).status).toBe(200)
    expect(charge('chg-a-x').status).toBe('ended')
    expect((await patch('chg-a-x', { status: 'active' })({})).status).toBe(400)
    expect(charge('chg-a-x').status).toBe('ended')
  })

  describe('transición condicionada al estado leído: el evento nunca contradice el estado final', () => {
    const events = () => tables.webhook_events.filter((e) => e.event_type === 'ancillary_charge.status_changed')
    // Simula a otro escritor que confirma un cambio justo antes de nuestro update.
    const otherWriter = (change: () => void) => {
      tracked.beforeExecute = (q) => {
        if (q.table === 'ancillary_charges' && q.op === 'update') {
          tracked.beforeExecute = undefined
          change()
        }
      }
    }
    beforeEach(() => loginAs('u-owner-a'))

    it('el update exige el estado leído, además de id y org', async () => {
      tracked.queries.length = 0
      await patch('chg-a')({})
      const update = tracked.queries.find((q) => q.table === 'ancillary_charges' && q.op === 'update')!
      expect(update.eq).toEqual(expect.arrayContaining([['id', 'chg-a'], ['org_id', ORG_A], ['status', 'active']]))
    })

    it('repetir la misma baja en serie: 200, un solo evento y ninguna escritura extra', async () => {
      expect((await patch('chg-a')({})).status).toBe(200)
      tracked.queries.length = 0
      expect((await patch('chg-a')({})).status).toBe(200)
      expect(events()).toHaveLength(1)
      expect(tracked.queries.filter((q) => q.op !== 'select')).toEqual([])
    })

    it('dos bajas iguales a la vez: las dos responden 200 y la transición se registra UNA vez', async () => {
      // El otro escritor termina el cargo (y registra su evento) antes de nuestro update.
      otherWriter(() => {
        charge('chg-a').status = 'ended'
        tables.webhook_events.push({ id: 'ev-otro', org_id: ORG_A, event_type: 'ancillary_charge.status_changed', payload: { charge_id: 'chg-a', from: 'active', to: 'ended' }, read: false })
      })
      const res = await patch('chg-a')({})
      expect(res.status).toBe(200)
      expect(charge('chg-a').status).toBe('ended')
      expect(events()).toHaveLength(1)
    })

    it('otro escritor reactiva el cargo en medio: 409, queda activo y NO hay evento de baja', async () => {
      charge('chg-a').status = 'inactive'
      otherWriter(() => {
        charge('chg-a').status = 'active'
      })
      const res = await patch('chg-a', { status: 'ended' })({})
      expect(res.status).toBe(409)
      expect((await jsonWithoutB(res)).error).toMatch(/cambió mientras se editaba/)
      expect(charge('chg-a').status).toBe('active')
      expect(events()).toEqual([])
    })

    it('otro escritor lo deja en la otra baja: 409, no se pisa y no hay evento', async () => {
      otherWriter(() => {
        charge('chg-a').status = 'inactive'
      })
      const res = await patch('chg-a', { status: 'ended' })({})
      expect(res.status).toBe(409)
      expect(charge('chg-a').status).toBe('inactive')
      expect(events()).toEqual([])
    })

    it('el cargo sale de la org entre la lectura y el update: 404, estado intacto y sin evento', async () => {
      otherWriter(() => {
        charge('chg-a').org_id = ORG_B
      })
      const res = await patch('chg-a')({})
      expect(res.status).toBe(404)
      expect(charge('chg-a').status).toBe('active')
      expect(events()).toEqual([])
    })

    it('el cargo se borra entre la lectura y el update: 404 y sin evento', async () => {
      otherWriter(() => {
        tables.ancillary_charges.splice(tables.ancillary_charges.findIndex((c) => c.id === 'chg-a'), 1)
      })
      expect((await patch('chg-a')({})).status).toBe(404)
      expect(events()).toEqual([])
    })
  })

  it.each([
    ['amount', { status: 'ended', amount: 1 }],
    ['contract_id', { status: 'ended', contract_id: 'ct-b' }],
    ['id', { status: 'ended', id: 'chg-b' }],
    ['organization_id', { status: 'ended', organization_id: ORG_B }],
  ])('solo cambia el status: un body con %s → 400 e intacto', async (_field, body) => {
    loginAs('u-owner-a')
    const before = snapshot(tables)
    expect((await patch('chg-a', body)({})).status).toBe(400)
    expect(tables).toEqual(before)
  })

  it('terminar conserva los pagos generados a partir del cargo', async () => {
    tables.payments.push({ id: 'pay-a-from-chg', org_id: ORG_A, contract_id: 'ct-a', status: 'paid', amount: 300, due_date: '2026-11-05', ancillary_charge_id: 'chg-a' })
    loginAs('u-owner-a')
    await patch('chg-a')({})
    expect(tables.payments.find((p) => p.id === 'pay-a-from-chg')!.ancillary_charge_id).toBe('chg-a')
    expect(tableIds('ancillary_charges')).toContain('chg-a')
  })

  it('API key + org A: termina lo de A; con org A no alcanza lo de B', async () => {
    expect((await patch('chg-b')(asOrg(ORG_A))).status).toBe(404)
    expect((await patch('chg-a')(asOrg(ORG_A))).status).toBe(200)
    expect(charge('chg-a').status).toBe('ended')
    expect(charge('chg-b').status).toBe('active')
  })

  it('id mal formado (22P02) → 404; sin id → 400', async () => {
    loginAs('u-owner-a')
    tracked.failSelects.add('ancillary_charges')
    tracked.failCode = '22P02'
    expect((await patch('no-es-uuid')({})).status).toBe(404)
    const noId = await chargesRoute.PATCH(buildRequest('PATCH', '/api/ancillary-charges', { body: { status: 'ended' } }))
    expect(noId.status).toBe(400)
  })
})

describe('#193 · la página /ancillary-charges termina el cargo por el servidor', () => {
  const page = readFileSync(path.resolve(__dirname, '../../../src/app/ancillary-charges/page.tsx'), 'utf8')
  const charge = (id: string) => tables.ancillary_charges.find((c) => c.id === id)!

  // El helper que usa la página, conectado a la ruta REAL: su fetch se
  // sustituye por una llamada directa al handler.
  beforeEach(() => {
    for (const c of tables.ancillary_charges) c.status = 'active'
    vi.stubGlobal('fetch', async (url: string, init: { method: string; headers: Record<string, string>; body: string }) =>
      chargesRoute.PATCH(buildRequest(init.method, url, { headers: init.headers, body: init.body })),
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  it('miembro activo: { ok: true } y el cargo queda terminado', async () => {
    loginAs('u-operator-a')
    expect(await endAncillaryCharge('chg-a')).toEqual({ ok: true })
    expect(charge('chg-a').status).toBe('ended')
  })

  it('membresía revocada: { ok: false } con el motivo, y el cargo sigue activo', async () => {
    loginAs('u-revoked-a')
    const result = await endAncillaryCharge('chg-a')
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()
    expect(charge('chg-a').status).toBe('active')
  })

  it('cargo de la compañía anterior (B activa, cargo de A): { ok: false }, no se toca', async () => {
    loginAs('u-multi', ORG_B)
    const result = await endAncillaryCharge('chg-a')
    expect(result).toEqual({ ok: false, error: 'Charge not found' })
    expect(charge('chg-a').status).toBe('active')
  })

  it('un 200 sin success, un error del servidor o un fallo de red nunca cuentan como terminado', async () => {
    for (const response of [
      () => new Response('{"success":false,"error":"x"}', { status: 200 }),
      () => new Response('{}', { status: 200 }),
      () => new Response('no es json', { status: 200 }),
      () => new Response('{"success":true}', { status: 500 }),
    ]) {
      vi.stubGlobal('fetch', async () => response())
      expect((await endAncillaryCharge('chg-a')).ok).toBe(false)
    }
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline')
    })
    expect(await endAncillaryCharge('chg-a')).toEqual({ ok: false, error: 'Error de red — intenta de nuevo' })
  })

  it('pide PATCH a la ruta del cargo con { status: "ended" }', async () => {
    const fetchMock = vi.fn(async () => new Response('{"success":true,"data":{}}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await endAncillaryCharge('chg a/1')
    expect(fetchMock).toHaveBeenCalledWith('/api/ancillary-charges?id=chg%20a%2F1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'ended' }),
    })
  })

  it('la página usa ese helper: sin DELETE, sin «Eliminar» y sin escribir el status desde el navegador', () => {
    expect(page).not.toMatch(/method:\s*'DELETE'/)
    expect(page).not.toMatch(/Eliminar/)
    expect(page).not.toMatch(/\.update\(\{ status: 'ended' \}\)/)
    expect(page).toMatch(/const result = await endAncillaryCharge\(endTarget\.id\)/)
    expect(page).toMatch(/if \(!result\.ok\) \{\s*toast\.error\(/)
  })

  it('el botón de confirmar está conectado, no aparece en un cargo terminado y la selección se descarta al cambiar de compañía', () => {
    expect(page).toMatch(/onClick=\{handleEnd\}/)
    expect(page).toMatch(/charge\.status !== 'ended' && \(/)
    expect(page).toMatch(/useEffect\(\(\) => \{\s*setEndTarget\(null\)\s*\}, \[orgId\]\)/)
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
  refFormatGuards(guardCtx(call), ['building_id'])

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
  refFormatGuards(guardCtx(call), ['contract_id', 'asset_id', 'building_id', 'unit_id'])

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
