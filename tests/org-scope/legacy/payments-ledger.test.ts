// BAW-2 (#72) · Grupo 3: pagos y bitácora — GET/POST /api/payments,
// PATCH /api/payments/[id] y GET /api/ledger. Solo integración: API key + org
// explícita. Org A no lee ni escribe lo de org B.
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

import * as paymentsRoute from '@/app/api/payments/route'
import * as paymentRoute from '@/app/api/payments/[id]/route'
import * as ledgerRoute from '@/app/api/ledger/route'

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
type PaymentOut = {
  id: string
  contract: null | { id: string; unit: { id: string } | null; occupant: { id: string } | null }
}

describe('GET /api/payments', () => {
  const call = (init: CallInit) => paymentsRoute.GET(buildRequest('GET', '/api/payments', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus pagos, con contrato, unidad y ocupante propios', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    const rows = json.data as PaymentOut[]
    expect(rows.map((p) => p.id).sort()).toEqual(['pay-a', 'pay-a-xct'])
    const own = rows.find((p) => p.id === 'pay-a')!
    expect(own.contract).toMatchObject({ id: 'ct-a', unit: { id: 'unit-a' }, occupant: { id: 'occ-a' } })
  })

  it('pago propio colgado de un contrato de otra org: el contrato llega en null', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect((json.data as PaymentOut[]).find((p) => p.id === 'pay-a-xct')!.contract).toBeNull()
  })

  it('contrato propio con unidad y ocupante de otra org: llegan en null (segundo salto)', async () => {
    tables.payments.push({ id: 'pay-a-x2', org_id: ORG_A, contract_id: 'ct-a-xkids', status: 'pending', amount: 1, due_date: '2026-11-05' })
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    const p = (json.data as PaymentOut[]).find((x) => x.id === 'pay-a-x2')!
    expect(p.contract).toMatchObject({ id: 'ct-a-xkids', unit: null, occupant: null })
  })

  it('org B ve lo suyo', async () => {
    const b = await (await call(asOrg(ORG_B))).json()
    expect((b.data as PaymentOut[]).map((p) => p.id)).toEqual(['pay-b'])
  })
})

describe('POST /api/payments', () => {
  const valid = { contract_id: 'ct-a', amount: 500, method: 'cash', reference: 'R-9' }
  const call = (init: CallInit) =>
    paymentsRoute.POST(buildRequest('POST', '/api/payments', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['contracts', 'units', 'occupants'], { refTables: ['contracts'] })
  refFormatGuards(guardCtx(call), ['contract_id'])

  it('un fallo de lectura no deja un pago a medias: el reintento registra UN solo pago', async () => {
    const paymentsBefore = tables.payments.length
    const eventsBefore = tables.webhook_events.length
    // Falla la lectura de la unidad del contrato (la que antes ocurría DESPUÉS
    // del insert y devolvía 500 con el pago ya guardado).
    tracked.failSelects.add('units')
    const first = await call(asOrg(ORG_A))
    expect(first.status).toBe(500)
    expect(tables.payments).toHaveLength(paymentsBefore)
    expect(tables.webhook_events).toHaveLength(eventsBefore)

    tracked.failSelects.clear()
    const retry = await call(asOrg(ORG_A))
    expect(retry.status).toBe(200)
    expect(tables.payments).toHaveLength(paymentsBefore + 1)
    expect(tables.payments.filter((p) => p.reference === 'R-9')).toHaveLength(1)
    expect(tables.webhook_events).toHaveLength(eventsBefore + 1)
  })

  it('tras el insert no hay ninguna lectura: nada puede convertir un pago guardado en 500', async () => {
    tracked.queries.length = 0
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    const insertAt = tracked.queries.findIndex((q) => q.table === 'payments' && q.op === 'insert')
    expect(insertAt).toBeGreaterThan(-1)
    const after = tracked.queries.slice(insertAt + 1)
    expect(after.filter((q) => q.op === 'select')).toEqual([])
    expect(after.map((q) => q.table)).toEqual(['webhook_events'])
  })

  it('si falla el registro del evento, el pago guardado responde 200 (no 500)', async () => {
    const paymentsBefore = tables.payments.length
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const real = (tracked.db as { from: (t: string) => unknown }).from
    ;(tracked.db as { from: (t: string) => unknown }).from = (t: string) => {
      if (t === 'webhook_events') throw new Error('network down')
      return real(t)
    }
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.payments).toHaveLength(paymentsBefore + 1)
    spy.mockRestore()
  })

  it('registra el pago en la org pedida y el evento en ESA org', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    const json = await jsonWithoutB(res)
    expect(tables.payments.at(-1)).toMatchObject({
      id: 'new-payments',
      org_id: ORG_A,
      contract_id: 'ct-a',
      amount: 500,
      amount_paid: 500,
      status: 'paid',
      method: 'cash',
      reference: 'R-9',
    })
    expect(json.data.contract.id).toBe('ct-a')
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: 'payment.received' })
  })

  it('contrato de otra org → 404, sin pago ni evento', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, contract_id: 'ct-b' } })
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it('campos extra del body no llegan a la fila (id, status, org)', async () => {
    await call({ ...asOrg(ORG_A), body: { ...valid, id: 'pay-b', status: 'void', organization_id: ORG_B } })
    const created = tables.payments.at(-1)!
    expect(created).toMatchObject({ id: 'new-payments', org_id: ORG_A, status: 'paid' })
    expect(created).not.toHaveProperty('organization_id')
    expect(byId('payments', 'pay-b')!.status).toBe('pending')
  })

  it('sin contract_id o sin amount → 400', async () => {
    expect((await call({ ...asOrg(ORG_A), body: { amount: 1 } })).status).toBe(400)
    expect((await call({ ...asOrg(ORG_A), body: { contract_id: 'ct-a' } })).status).toBe(400)
  })
})

describe('PATCH /api/payments/[id]', () => {
  const callId = (id: string, body: unknown = { notes: 'ok' }) => (init: CallInit) =>
    paymentRoute.PATCH(buildRequest('PATCH', `/api/payments/${id}`, { body, ...init }), { params: { id } })
  integrationGuards(guardCtx(callId('pay-a')))
  readFailureGuards(guardCtx(callId('pay-a')), ['payments', 'contracts', 'units', 'occupants'])

  it('la lectura previa y el update filtran por org, y el update exige el contrato leído', async () => {
    tracked.queries.length = 0
    expect((await callId('pay-a')(asOrg(ORG_A))).status).toBe(200)
    const onPayments = tracked.queries.filter((q) => q.table === 'payments')
    expect(onPayments.map((q) => q.op)).toEqual(['select', 'update'])
    for (const q of onPayments) expect(q.eq).toContainEqual(['org_id', ORG_A])
    expect(onPayments[1].eq).toContainEqual(['contract_id', 'ct-a'])
  })

  it('otro escritor mueve el pago de contrato entre la lectura y el update → 409, nada guardado', async () => {
    tracked.beforeExecute = (q) => {
      if (q.table === 'payments' && q.op === 'update') {
        tracked.beforeExecute = undefined
        byId('payments', 'pay-a')!.contract_id = 'ct-a-xkids' // lo confirma el otro escritor
      }
    }
    const res = await callId('pay-a')(asOrg(ORG_A))
    expect(res.status).toBe(409)
    expect((await jsonWithoutB(res)).error).toMatch(/cambió mientras se editaba/)
    expect(byId('payments', 'pay-a')).not.toHaveProperty('notes')
    expect(tables.webhook_events.some((e) => e.event_type === 'payment.updated')).toBe(false)
  })

  it('#196 · el pago pasa a OTRA org entre la lectura y el update → 404: la relectura también filtra por org', async () => {
    tracked.beforeExecute = (q) => {
      if (q.table === 'payments' && q.op === 'update') {
        tracked.beforeExecute = undefined
        byId('payments', 'pay-a')!.org_id = ORG_B
      }
    }
    const res = await callId('pay-a')(asOrg(ORG_A))
    // 409 diría «existe pero cambió»: revelaría una fila que ya es de otra org.
    expect(res.status).toBe(404)
    expect(byId('payments', 'pay-a')).not.toHaveProperty('notes')
  })

  it('el pago se borra entre la lectura y el update → 404 (no un 409)', async () => {
    tracked.beforeExecute = (q) => {
      if (q.table === 'payments' && q.op === 'update') {
        tracked.beforeExecute = undefined
        tables.payments.splice(tables.payments.findIndex((p) => p.id === 'pay-a'), 1)
      }
    }
    expect((await callId('pay-a')(asOrg(ORG_A))).status).toBe(404)
  })

  it('tras el update no hay ninguna lectura', async () => {
    tracked.queries.length = 0
    expect((await callId('pay-a')(asOrg(ORG_A))).status).toBe(200)
    const updateAt = tracked.queries.findIndex((q) => q.table === 'payments' && q.op === 'update')
    expect(tracked.queries.slice(updateAt + 1).filter((q) => q.op === 'select')).toEqual([])
  })

  it('pago propio → se actualiza y el evento cae en ESA org', async () => {
    const res = await callId('pay-a')(asOrg(ORG_A))
    expect(res.status).toBe(200)
    await jsonWithoutB(res)
    expect(byId('payments', 'pay-a')!.notes).toBe('ok')
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: 'payment.updated' })
  })

  it('pago de otra org → 404, intacto y sin evento', async () => {
    const before = snapshot(tables)
    const res = await callId('pay-b')(asOrg(ORG_A))
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it('org_id, contract_id e id del body no mueven el pago', async () => {
    await callId('pay-a', { notes: 'ok', organization_id: ORG_B, contract_id: 'ct-b', id: 'pay-x' })(asOrg(ORG_A))
    expect(byId('payments', 'pay-a')).toMatchObject({ org_id: ORG_A, contract_id: 'ct-a', notes: 'ok' })
  })

  it('pago propio colgado de un contrato ajeno: se actualiza, el contrato llega en null', async () => {
    const res = await callId('pay-a-xct')(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect((await jsonWithoutB(res)).data.contract).toBeNull()
  })
})

describe('GET /api/ledger', () => {
  const call = (init: CallInit) => ledgerRoute.GET(buildRequest('GET', '/api/ledger', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve su bitácora', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(json.data.map((r: { id: string }) => r.id)).toEqual(['led-a'])
  })

  it('filtrar por un contrato o unidad de otra org no devuelve nada', async () => {
    const byContract = await jsonWithoutB(await call({ ...asOrg(ORG_A), query: 'contract_id=ct-b' }))
    const byUnit = await jsonWithoutB(await call({ ...asOrg(ORG_A), query: 'unit_id=unit-b' }))
    expect(byContract.data).toEqual([])
    expect(byUnit.data).toEqual([])
  })
})

describe('POST /api/ledger sigue en sesión con finance.record_receipt (#166)', () => {
  it('la API key con org explícita no lo abre', async () => {
    const before = snapshot(tables)
    const res = await ledgerRoute.POST(
      buildRequest('POST', '/api/ledger', {
        ...asOrg(ORG_A),
        body: { contract_id: 'ct-a', unit_id: 'unit-a', amount: 1, confirmed_by: 'x' },
      }),
    )
    expect(res.status).toBe(401)
    expect(tables).toEqual(before)
  })
})
