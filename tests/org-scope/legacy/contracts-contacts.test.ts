// BAW-2 (#72) · Grupo 2: contratos y contactos — GET/POST /api/contracts,
// GET /api/contracts/overdue y GET/POST/PATCH /api/contacts. Solo integración:
// API key + org explícita. Org A no lee ni escribe lo de org B.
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

import * as contractsRoute from '@/app/api/contracts/route'
import * as overdueRoute from '@/app/api/contracts/overdue/route'
import * as contactsRoute from '@/app/api/contacts/route'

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
const byId = (table: string, id: string) => tables[table].find((r) => r.id === id)
type ContractOut = { id: string; unit: { id: string } | null; occupant: { id: string } | null }

describe.each([
  ['GET /api/contracts', (init: CallInit) => contractsRoute.GET(buildRequest('GET', '/api/contracts', init))],
  ['GET /api/contracts?status=active', (init: CallInit) => contractsRoute.GET(buildRequest('GET', '/api/contracts?status=active', init))],
  ['GET /api/contracts/overdue', (init: CallInit) => overdueRoute.GET(buildRequest('GET', '/api/contracts/overdue', init))],
])('%s', (_name, call) => {
  integrationGuards(guardCtx(call))

  it('org A solo ve sus contratos, con su unidad y su ocupante', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T12:00:00Z'), toFake: ['Date'] })
    try {
      const json = await jsonWithoutB(await call(asOrg(ORG_A)))
      const rows = json.data as ContractOut[]
      expect(rows.map((c) => c.id).sort()).toEqual(['ct-a', 'ct-a-xkids'])
      const own = rows.find((c) => c.id === 'ct-a')!
      expect(own.unit?.id).toBe('unit-a')
      expect(own.occupant?.id).toBe('occ-a')
    } finally {
      vi.useRealTimers()
    }
  })

  it('contrato propio con hijos de otra org: los hijos llegan en null, nunca los datos ajenos', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T12:00:00Z'), toFake: ['Date'] })
    try {
      const json = await jsonWithoutB(await call(asOrg(ORG_A)))
      const cross = (json.data as ContractOut[]).find((c) => c.id === 'ct-a-xkids')!
      expect(cross.unit).toBeNull()
      expect(cross.occupant).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('org B ve lo suyo', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T12:00:00Z'), toFake: ['Date'] })
    try {
      const b = await (await call(asOrg(ORG_B))).json()
      expect((b.data as ContractOut[]).map((c) => c.id)).toEqual(['ct-b'])
      expect(b.data[0].unit.id).toBe('unit-b')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('GET /api/contracts/overdue · solo cuentan los pagos de la org', () => {
  const call = (init: CallInit) => overdueRoute.GET(buildRequest('GET', '/api/contracts/overdue', init))

  it('un pago de OTRA org colgado del contrato de A no lo saca de vencidos', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T12:00:00Z'), toFake: ['Date'] })
    try {
      tables.payments.push({ id: 'pay-b-on-ct-a', org_id: ORG_B, contract_id: 'ct-a', status: 'paid', amount: 1, due_date: '2026-11-05' })
      const json = await jsonWithoutB(await call(asOrg(ORG_A)))
      expect((json.data as ContractOut[]).map((c) => c.id).sort()).toEqual(['ct-a', 'ct-a-xkids'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('un pago propio sí lo saca de vencidos', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T12:00:00Z'), toFake: ['Date'] })
    try {
      tables.payments.push({ id: 'pay-a-paid', org_id: ORG_A, contract_id: 'ct-a', status: 'paid', amount: 1, due_date: '2026-11-05' })
      const json = await jsonWithoutB(await call(asOrg(ORG_A)))
      expect((json.data as ContractOut[]).map((c) => c.id)).toEqual(['ct-a-xkids'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('POST /api/contracts', () => {
  const valid = {
    unit_id: 'unit-a2',
    occupant_id: 'occ-a',
    start_date: '2026-12-01',
    end_date: '2027-11-30',
    monthly_amount: 9000,
    payment_day: 5,
  }
  const call = (init: CallInit) =>
    contractsRoute.POST(buildRequest('POST', '/api/contracts', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['units', 'occupants'], { refTables: ['units', 'occupants'] })
  refFormatGuards(guardCtx(call), ['unit_id', 'occupant_id', 'payer_occupant_id'])

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      unit_id: 'unit-a2', occupant_id: 'occ-a', payer_occupant_id: 'occ-a', start_date: '2026-12-01',
      end_date: '2027-11-30', monthly_amount: 9000, deposit_amount: 9000, deposit_paid: false, payment_day: 5,
      status: 'active', contract_url: 'https://x.test/c.pdf', notes: 'n', aval: 'a', curp_arrendatario: 'c',
      domicilio_arrendatario: 'd', drive_folder_url: 'https://x.test/f', rent_type: 'LTR', billing_start_date: '2026-12-01',
    }
    const res = await call({ ...asOrg(ORG_A), body: all })
    expect(res.status).toBe(200)
    expect(tables.contracts.at(-1)).toEqual({ id: 'new-contracts', ...all, org_id: ORG_A })
  })

  it('la respuesta trae unidad y ocupante sin leer nada DESPUÉS del insert', async () => {
    tracked.queries.length = 0
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    const insertAt = tracked.queries.findIndex((q) => q.table === 'contracts' && q.op === 'insert')
    const after = tracked.queries.slice(insertAt + 1)
    expect(after.filter((q) => q.op === 'select')).toEqual([])
    expect(after.map((q) => q.table)).toEqual(['webhook_events'])
  })

  it('crea el contrato en la org pedida y registra el evento en ESA org', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    const json = await jsonWithoutB(res)
    expect(tables.contracts.at(-1)).toEqual({ id: 'new-contracts', ...valid, org_id: ORG_A })
    expect(json.data.unit.id).toBe('unit-a2')
    expect(json.data.occupant.id).toBe('occ-a')
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: 'contract.created' })
    expect(tables.webhook_events.filter((e) => e.org_id === ORG_B)).toHaveLength(1)
  })

  it.each([
    ['unit_id', 'unit-b'],
    ['occupant_id', 'occ-b'],
    ['payer_occupant_id', 'occ-b'],
  ])('%s de otra org → 404, sin contrato ni evento', async (field, foreignId) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: foreignId } })
    expect(res.status).toBe(404)
    expect((await res.json()).error).toContain(field)
    expect(tables).toEqual(before)
  })

  it.each([
    ['id', 'ct-b'],
    ['created_at', '2020-01-01'],
    ['archived_at', '2020-01-01'],
    ['signature_status', 'signed'],
    ['mifiel_document_id', 'x'],
    ['engagement_id', 'x'],
    ['rent', 9000],
  ])('campo fuera de la lista blanca (%s) → 400 y no se inserta', async (field, value) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: value } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain(field)
    expect(tables).toEqual(before)
  })

  it('header de A + body.org_id de B → 400: no se escribe en ninguna', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, org_id: ORG_B } })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })
})

describe('GET /api/contacts', () => {
  const call = (init: CallInit) => contactsRoute.GET(buildRequest('GET', '/api/contacts', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus contactos y el conteo usa solo SUS reservas', async () => {
    // Una reserva de B a nombre de «Ana»: no debe sumar al contacto de A.
    tables.reservations.push({
      id: 'res-b-ana',
      organization_id: ORG_B,
      unit_id: 'unit-b',
      guest_name: 'Ana',
      guest_email: 'ana@a.test',
      check_in: '2027-01-01',
    })
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(json.data).toHaveLength(1)
    expect(json.data[0]).toMatchObject({ id: 'occ-a', reservation_count: 1, last_reservation: '2026-12-01' })
  })

  it('org sin contactos → lista vacía', async () => {
    tables.occupants = tables.occupants.filter((o) => o.org_id !== ORG_A)
    tracked = trackedDb(tables)
  h.db = tracked.db
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(json.data).toEqual([])
  })
})

describe('POST /api/contacts', () => {
  const call = (init: CallInit) =>
    contactsRoute.POST(buildRequest('POST', '/api/contacts', { body: { name: 'Nuevo', phone: '555' }, ...init }))
  integrationGuards(guardCtx(call))

  it('crea el contacto en la org pedida', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.occupants.at(-1)).toMatchObject({ org_id: ORG_A, name: 'Nuevo', phone: '555' })
  })

  it('campos extra del body no llegan a la fila (id, archived_at)', async () => {
    await call({ ...asOrg(ORG_A), body: { name: 'Nuevo', id: 'occ-b', archived_at: '2020-01-01' } })
    const created = tables.occupants.at(-1)!
    expect(created.id).toBe('new-occupants')
    expect(created).not.toHaveProperty('archived_at')
    expect(byId('occupants', 'occ-b')!.name).toBe('ZZ-B Beto')
  })
})

describe('PATCH /api/contacts', () => {
  const callWith = (body: unknown) => (init: CallInit) =>
    contactsRoute.PATCH(buildRequest('PATCH', '/api/contacts', { body, ...init }))
  integrationGuards(guardCtx(callWith({ id: 'occ-a', phone: '999' })))

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      name: 'Ana B', phone: '1', email: 'a@b.test', type: 'both', kind: 'person', notes: 'n', id_type: 'INE',
      id_number: '123', rfc: 'XAXX010101000', razon_social: 'rs', regimen_fiscal: '605', cp_fiscal: '01000',
      email_factura: 'f@b.test', requiere_factura: true,
    }
    const res = await callWith({ id: 'occ-a', ...all })(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(byId('occupants', 'occ-a')).toMatchObject({ id: 'occ-a', org_id: ORG_A, ...all })
  })

  it('contacto propio → se actualiza', async () => {
    const res = await callWith({ id: 'occ-a', phone: '999' })(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(byId('occupants', 'occ-a')!.phone).toBe('999')
  })

  it('contacto de otra org → 404 e intacto', async () => {
    const before = snapshot(tables)
    const res = await callWith({ id: 'occ-b', phone: '999' })(asOrg(ORG_A))
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it.each([
    ['archived_at', '2026-01-01'],
    ['organization_id', ORG_B],
    ['created_at', '2020-01-01'],
  ])('campo fuera de la lista blanca (%s) → 400 e intacto', async (field, value) => {
    const before = snapshot(tables)
    const res = await callWith({ id: 'occ-a', phone: '999', [field]: value })(asOrg(ORG_A))
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })

  it('header de A + body.org_id de B → 400 e intacto', async () => {
    const before = snapshot(tables)
    const res = await callWith({ id: 'occ-a', phone: '999', org_id: ORG_B })({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A } })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })

  it('sin id → 400', async () => {
    expect((await callWith({ phone: '999' })(asOrg(ORG_A))).status).toBe(400)
  })
})

describe('DELETE de contratos y contactos sigue en sesión owner/admin (#166)', () => {
  it.each([
    ['contracts', contractsRoute, 'ct-a'],
    ['contacts', contactsRoute, 'occ-a'],
  ] as const)('%s: la API key con org explícita no lo abre', async (path, route, id) => {
    const before = snapshot(tables)
    const res = await route.DELETE(buildRequest('DELETE', `/api/${path}?id=${id}`, asOrg(ORG_A)))
    expect(res.status).toBe(401)
    expect(tables).toEqual(before)
  })
})
