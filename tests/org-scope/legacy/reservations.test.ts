// BAW-2 (#72) · Grupo 4: reservas — GET/POST/PATCH /api/reservations y
// PATCH /api/reservations/[id]. Solo integración: API key + org explícita.
// La columna de org de `reservations` es `organization_id`. Org A no lee ni
// escribe lo de org B.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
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

import * as reservationsRoute from '@/app/api/reservations/route'
import * as reservationRoute from '@/app/api/reservations/[id]/route'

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
  readFailureGuards(guardCtx(call), ['units'], { refTables: ['units'] })
  refFormatGuards(guardCtx(call), ['unit_id'])

  it('tras el insert no hay ninguna lectura', async () => {
    tracked.queries.length = 0
    expect((await call(asOrg(ORG_A))).status).toBe(200)
    const insertAt = tracked.queries.findIndex((q) => q.table === 'reservations' && q.op === 'insert')
    expect(insertAt).toBeGreaterThan(-1)
    expect(tracked.queries.slice(insertAt + 1)).toEqual([])
  })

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
  readFailureGuards(guardCtx(patch('res-a', { status: 'cancelled' })), ['reservations', 'units'], { refTables: ['units'] })
  refFormatGuards(guardCtx(patch('res-a', { status: 'cancelled' })), ['unit_id'])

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

  it('reserva propia que apunta a una unidad AJENA: no se puede editar sin corregir la unidad → 409', async () => {
    // Cambiar fechas o estado movería la disponibilidad de la unidad de B.
    for (const updates of [{ status: 'cancelled' }, { check_in: '2027-02-01' }, { notes: 'ok' }]) {
      const before = snapshot(tables)
      const res = await patch('res-a-xunit', updates)(asOrg(ORG_A))
      expect(res.status).toBe(409)
      expect((await jsonWithoutB(res)).error).toMatch(/unit_id/)
      expect(tables).toEqual(before)
    }
  })

  it('…y se corrige mandando unit_id de una unidad propia', async () => {
    const res = await patch('res-a-xunit', { unit_id: 'unit-a2', status: 'cancelled' })(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect((await jsonWithoutB(res)).data.unit.id).toBe('unit-a2')
    expect(byId('res-a-xunit')).toMatchObject({ unit_id: 'unit-a2', status: 'cancelled', organization_id: ORG_A })
  })

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      unit_id: 'unit-a2', guest_name: 'G', guest_phone: '1', guest_email: 'g@a.test', check_in: '2027-03-01',
      check_out: '2027-03-03', mode: 'full', rooms_count: 1, beds_count: 2, guests_count: 2, price_per_night: 900,
      total_price: 1800, status: 'confirmed', payment_status: 'pending', amount_paid: 0, notes: 'n',
      check_in_code: '1234', wifi_name: 'w', wifi_password: 'p', house_rules: 'r', check_in_instructions: 'i',
    }
    const res = await patch('res-a', all)(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(byId('res-a')).toMatchObject({ id: 'res-a', organization_id: ORG_A, ...all })
  })

  it('la lectura previa y el update filtran por org, y el update exige la unidad leída', async () => {
    tracked.queries.length = 0
    expect((await patch('res-a', { notes: 'ok' })(asOrg(ORG_A))).status).toBe(200)
    const onReservations = tracked.queries.filter((q) => q.table === 'reservations')
    expect(onReservations.map((q) => q.op)).toEqual(['select', 'update'])
    for (const q of onReservations) expect(q.eq).toContainEqual(['organization_id', ORG_A])
    expect(onReservations[1].eq).toContainEqual(['unit_id', 'unit-a'])
  })

  it('dos PATCH a la vez: si otro reasigna la unidad entre la lectura y el update → 409, nada guardado', async () => {
    // El primer PATCH (notas) ya leyó y validó unit-a; antes de que escriba,
    // otro PATCH confirma el cambio de la reserva a unit-a2.
    tracked.beforeExecute = (q) => {
      if (q.table === 'reservations' && q.op === 'update') {
        tracked.beforeExecute = undefined
        byId('res-a').unit_id = 'unit-a2'
      }
    }
    const res = await patch('res-a', { notes: 'ok' })(asOrg(ORG_A))
    expect(res.status).toBe(409)
    expect((await jsonWithoutB(res)).error).toMatch(/cambió mientras se editaba/)
    expect(byId('res-a')).toMatchObject({ unit_id: 'unit-a2' })
    expect(byId('res-a')).not.toHaveProperty('notes')
  })

  it('…y si lo que otro escritor deja es una unidad AJENA, tampoco se escribe', async () => {
    tracked.beforeExecute = (q) => {
      if (q.table === 'reservations' && q.op === 'update') {
        tracked.beforeExecute = undefined
        byId('res-a').unit_id = 'unit-b'
      }
    }
    const before = byId('res-a').check_in
    const res = await patch('res-a', { check_in: '2027-05-01' })(asOrg(ORG_A))
    expect(res.status).toBe(409)
    expect(byId('res-a').check_in).toBe(before)
  })

  it('#196 · la reserva pasa a OTRA org entre la lectura y el update → 404: la relectura también filtra por org', async () => {
    tracked.beforeExecute = (q) => {
      if (q.table === 'reservations' && q.op === 'update') {
        tracked.beforeExecute = undefined
        byId('res-a').organization_id = ORG_B
      }
    }
    const res = await patch('res-a', { notes: 'ok' })(asOrg(ORG_A))
    expect(res.status).toBe(404)
    expect(byId('res-a')).not.toHaveProperty('notes')
  })

  it('unit_id null explícito sigue siendo válido: deja la reserva sin unidad', async () => {
    const res = await patch('res-a', { unit_id: null })(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(byId('res-a').unit_id).toBeNull()
  })

  it('la reserva se borra entre la lectura y el update → 404 (no un 409)', async () => {
    tracked.beforeExecute = (q) => {
      if (q.table === 'reservations' && q.op === 'update') {
        tracked.beforeExecute = undefined
        tables.reservations.splice(tables.reservations.findIndex((r) => r.id === 'res-a'), 1)
      }
    }
    expect((await patch('res-a', { notes: 'ok' })(asOrg(ORG_A))).status).toBe(404)
  })

  it('reserva sin unidad (unit_id null): se puede editar y asignarle una unidad propia', async () => {
    tables.reservations.push({ id: 'res-a-nounit', organization_id: ORG_A, unit_id: null, guest_name: 'Sin unidad', status: 'tentative' })
    const edit = await patch('res-a-nounit', { notes: 'ok' })(asOrg(ORG_A))
    expect(edit.status).toBe(200)
    expect((await jsonWithoutB(edit)).data.unit).toBeNull()
    const assign = await patch('res-a-nounit', { unit_id: 'unit-a2' })(asOrg(ORG_A))
    expect(assign.status).toBe(200)
    expect(byId('res-a-nounit')).toMatchObject({ unit_id: 'unit-a2', notes: 'ok' })
  })

  describe('#195 · reserva confirmada por Stripe: lo pagado no se edita por esta ruta', () => {
    const stripeRow = () => ({
      id: 'res-a-stripe',
      organization_id: ORG_A,
      unit_id: 'unit-a2',
      guest_name: 'Sara',
      check_in: '2027-04-01',
      check_out: '2027-04-03',
      status: 'confirmed',
      total_price: 2000,
      payment_status: 'paid',
      amount_paid: 2000,
      platform: 'direct',
      stripe_checkout_session_id: 'cs_test_a',
    })
    beforeEach(() => {
      tables.reservations.push(stripeRow())
    })

    it.each([
      ['payment_status', { payment_status: 'pending' }],
      ['amount_paid', { amount_paid: 0 }],
      ['los dos', { payment_status: 'partial', amount_paid: 1 }],
      ['el mismo valor que ya tiene', { payment_status: 'paid', amount_paid: 2000 }],
      ['mezclado con campos sí editables', { notes: 'ok', status: 'cancelled', amount_paid: 5 }],
    ])('cambiar %s → 409 y la reserva queda intacta', async (_name, updates) => {
      const before = snapshot(tables)
      const res = await patch('res-a-stripe', updates)(asOrg(ORG_A))
      expect(res.status).toBe(409)
      const json = await jsonWithoutB(res)
      expect(json.error).toMatch(/confirmada por Stripe/)
      for (const field of Object.keys(updates).filter((k) => k === 'payment_status' || k === 'amount_paid')) {
        expect(json.error).toContain(field)
      }
      expect(tables).toEqual(before)
    })

    it('una marca de checkout vacía también cuenta como checkout (no hay tercer estado)', async () => {
      byId('res-a-stripe').stripe_checkout_session_id = ''
      const before = snapshot(tables)
      const res = await patch('res-a-stripe', { amount_paid: 0 })(asOrg(ORG_A))
      expect(res.status).toBe(409)
      expect((await jsonWithoutB(res)).error).toMatch(/confirmada por Stripe/)
      expect(tables).toEqual(before)
    })

    it('el rechazo ocurre antes de cualquier escritura', async () => {
      tracked.queries.length = 0
      await patch('res-a-stripe', { amount_paid: 0 })(asOrg(ORG_A))
      expect(tracked.queries.filter((q) => q.op !== 'select')).toEqual([])
    })

    it('los demás campos de una reserva de Stripe se siguen editando; lo pagado no cambia', async () => {
      const res = await patch('res-a-stripe', { notes: 'llega tarde', check_in_code: '4321', status: 'checked_in' })(asOrg(ORG_A))
      expect(res.status).toBe(200)
      expect(byId('res-a-stripe')).toMatchObject({
        notes: 'llega tarde',
        check_in_code: '4321',
        status: 'checked_in',
        payment_status: 'paid',
        amount_paid: 2000,
        stripe_checkout_session_id: 'cs_test_a',
      })
    })

    it('reserva SIN checkout: la captura manual de lo pagado sigue funcionando', async () => {
      const res = await patch('res-a', { payment_status: 'partial', amount_paid: 500 })(asOrg(ORG_A))
      expect(res.status).toBe(200)
      expect(byId('res-a')).toMatchObject({ payment_status: 'partial', amount_paid: 500 })
    })

    it('el update de campos de pago exige que la reserva siga sin checkout (no depende solo de la lectura)', async () => {
      tracked.queries.length = 0
      await patch('res-a', { amount_paid: 500 })(asOrg(ORG_A))
      const update = tracked.queries.find((q) => q.table === 'reservations' && q.op === 'update')!
      expect(update.is).toContainEqual(['stripe_checkout_session_id', null])
      // Sin campos de pago no hace falta esa condición.
      tracked.queries.length = 0
      await patch('res-a', { notes: 'ok' })(asOrg(ORG_A))
      const plain = tracked.queries.find((q) => q.table === 'reservations' && q.op === 'update')!
      expect(plain.is).toEqual([])
    })

    it('si Stripe confirma la reserva entre la lectura y el update → 409, lo pagado no se pisa', async () => {
      tracked.beforeExecute = (q) => {
        if (q.table === 'reservations' && q.op === 'update') {
          tracked.beforeExecute = undefined
          Object.assign(byId('res-a'), { stripe_checkout_session_id: 'cs_test_race', payment_status: 'paid', amount_paid: 9000 })
        }
      }
      const res = await patch('res-a', { payment_status: 'pending', amount_paid: 0 })(asOrg(ORG_A))
      expect(res.status).toBe(409)
      expect(byId('res-a')).toMatchObject({ payment_status: 'paid', amount_paid: 9000 })
    })

    it('reserva de Stripe de OTRA org → 404, igual que cualquier reserva ajena (no revela que es de Stripe)', async () => {
      tables.reservations.push({ ...stripeRow(), id: 'res-b-stripe', organization_id: ORG_B, unit_id: 'unit-b', stripe_checkout_session_id: 'cs_test_b' })
      const before = snapshot(tables)
      const stripe = await patch('res-b-stripe', { amount_paid: 0 })(asOrg(ORG_A))
      const plain = await patch('res-b', { amount_paid: 0 })(asOrg(ORG_A))
      expect(stripe.status).toBe(404)
      expect(await stripe.text()).toBe(await plain.text())
      expect(tables).toEqual(before)
    })
  })

  it('tras el update no hay ninguna lectura', async () => {
    tracked.queries.length = 0
    expect((await patch('res-a', { notes: 'ok' })(asOrg(ORG_A))).status).toBe(200)
    const updateAt = tracked.queries.findIndex((q) => q.table === 'reservations' && q.op === 'update')
    expect(updateAt).toBeGreaterThan(-1)
    expect(tracked.queries.slice(updateAt + 1)).toEqual([])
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
