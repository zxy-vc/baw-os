import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'
import { hashApiKey } from '@/lib/agents/auth'
import { GET } from '@/app/api/v1/units/[id]/availability/route'
import { contractToStay, freeNightsInWindow } from '@/lib/calendar-occupancy'

const fixture = vi.hoisted(() => ({ db: null as ReturnType<typeof makeFakeSupabase> | null }))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => fixture.db }))

const UNIT_A = '10000000-0000-4000-8000-000000000001'
const UNIT_B = '10000000-0000-4000-8000-000000000002'
const KEY = 'sk_test_availability'
let tables: Record<string, Row[]>

beforeEach(async () => {
  tables = {
    units: [
      { id: UNIT_A, org_id: 'org-a', archived_at: null },
      { id: UNIT_B, org_id: 'org-b', archived_at: null },
    ],
    agent_credentials: [{
      id: 'cred-a', agent_id: 'test-agent', org_id: 'org-a', status: 'active',
      api_key_prefix: KEY.slice(0, 12), api_key_hash: await hashApiKey(KEY), scopes: ['units:read'],
    }],
    contracts: [],
    reservations: [],
    reservation_holds: [],
    unit_blocks: [],
    agent_policies: [],
  }
  fixture.db = makeFakeSupabase(tables)
})

function get(id = UNIT_A, dates = '?from=2030-04-03&to=2030-04-05', key: string | null = KEY) {
  return GET(new NextRequest(`http://local/api/v1/units/${id}/availability${dates}`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  }))
}

async function availability() {
  const res = await get()
  expect(res.status).toBe(200)
  return (await res.json()).data
}

describe('GET /v1/units/:id/availability', () => {
  it('aplica credencial, scope, política de lectura y org', async () => {
    expect((await get(UNIT_A, undefined, null)).status).toBe(401)
    expect((await get(UNIT_B)).status).toBe(404)
    tables.agent_credentials[0].scopes = []
    expect((await get()).status).toBe(403)
    tables.agent_credentials[0].scopes = ['units:read']
    tables.agent_policies.push({ org_id: 'org-a', agent_id: 'test-agent', autonomy_level: 0 })
    expect((await get()).status).toBe(403)
  })

  it('falla cerrado si no se puede consultar la política de lectura', async () => {
    const db = fixture.db!
    const from = db.from.bind(db)
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'agent_policies') {
        query.then = (resolve, reject) =>
          Promise.resolve({ data: null, error: { message: 'unavailable' } }).then(resolve, reject)
      }
      return query
    })
    expect((await get()).status).toBe(500)
  })

  it.each(['', '?from=2030-02-30&to=2030-04-05', '?from=2030-04-05&to=2030-04-05', '?from=2030-04-06&to=2030-04-05'])(
    'rechaza rangos inválidos (%s)', async (dates) => {
      expect((await get(UNIT_A, dates)).status).toBe(400)
    },
  )

  it('protege el fin inclusivo del contrato y busca otra ventana de la misma duración', async () => {
    tables.contracts.push({
      org_id: 'org-a', unit_id: UNIT_A, status: 'active', start_date: '2030-04-01', end_date: '2030-04-03', archived_at: null,
      occupant_name: 'Dato privado', monthly_amount: 7250,
    })
    tables.reservations.push({
      organization_id: 'org-a', unit_id: UNIT_A, status: 'confirmed', check_in: '2030-04-05', check_out: '2030-04-07',
      guest_name: 'Dato privado', total_price: 2700,
    })
    tables.unit_blocks.push({ org_id: 'org-a', unit_id: UNIT_A, start_date: '2030-04-07', end_date: '2030-04-07' })
    expect(await availability()).toEqual({ available: false, next_available_from: '2030-04-08' })
    const res = await get(UNIT_A, '?from=2030-04-08&to=2030-04-09')
    expect((await res.json()).data).toEqual({ available: true })
  })

  it('con contrato abierto omite el siguiente día libre, aunque haya una página previa de historial', async () => {
    tables.contracts = Array.from({ length: 501 }, (_, i) => ({
      id: `contract-${String(i).padStart(3, '0')}`, org_id: 'org-a', unit_id: UNIT_A,
      status: 'renewed', start_date: '2000-01-01', end_date: i === 500 ? null : '2001-01-01', archived_at: null,
    }))
    expect(await availability()).toEqual({ available: false })
  })

  it('no salta contratos si se retira una fila antes de leer la siguiente página', async () => {
    tables.contracts = Array.from({ length: 501 }, (_, i) => ({
      id: `contract-${String(i).padStart(3, '0')}`, org_id: 'org-a', unit_id: UNIT_A,
      status: 'active', start_date: i === 500 ? '2030-04-01' : '2040-01-01', end_date: null, archived_at: null,
    }))
    const db = fixture.db!
    const from = db.from.bind(db)
    let pages = 0
    vi.spyOn(db, 'from').mockImplementation((table) => {
      if (table === 'contracts' && ++pages === 2) tables.contracts.shift()
      return from(table)
    })
    expect(await availability()).toEqual({ available: false })
    expect(pages).toBe(2)
  })

  it.each(['9999-12-31', 'infinity'])('un contrato con fin %s sigue bloqueando el rango', async (end_date) => {
    tables.contracts.push({
      org_id: 'org-a', unit_id: UNIT_A, status: 'active', start_date: '2030-04-01', end_date, archived_at: null,
    })
    expect(await availability()).toEqual({ available: false })
  })

  it('no ofrece una salida cuando el contrato sigue en renovación', async () => {
    const contract = {
      id: 'renewal-a', org_id: 'org-a', unit_id: UNIT_A, status: 'en_renovacion',
      start_date: '2030-01-01', end_date: '2030-04-02', archived_at: null,
      rent_type: 'LTR', monthly_amount: null,
    }
    tables.contracts.push(contract)
    expect(await availability()).toEqual({ available: false })
    expect(freeNightsInWindow([contractToStay(contract)!], '2030-04-03', 2)).toBe(0)
  })

  it('incluye apartados vigentes de checkout de la unidad y excluye los vencidos y ajenos', async () => {
    tables.reservation_holds.push(
      { id: 'hold-a', unit_id: UNIT_A, organization_id: 'org-a', from_date: '2030-04-04', to_date: '2030-04-06', expires_at: '2099-01-01T00:00:00Z' },
      { id: 'hold-b', unit_id: UNIT_B, organization_id: null, from_date: '2030-04-03', to_date: '2030-04-07', expires_at: '2099-01-01T00:00:00Z' },
      { id: 'hold-cross', unit_id: UNIT_A, organization_id: 'org-b', from_date: '2030-04-03', to_date: '2030-04-07', expires_at: '2099-01-01T00:00:00Z' },
      { id: 'hold-old', unit_id: UNIT_A, organization_id: null, from_date: '2030-04-06', to_date: '2030-04-08', expires_at: '2000-01-01T00:00:00Z' },
    )
    expect(await availability()).toEqual({ available: false, next_available_from: '2030-04-06' })
  })

  it('acepta un apartado cuyo plazo de vencimiento es infinity', async () => {
    tables.reservation_holds.push({
      id: 'hold-a', unit_id: UNIT_A, organization_id: null, from_date: '2030-04-04', to_date: '2030-04-06', expires_at: 'infinity',
    })
    expect(await availability()).toEqual({ available: false, next_available_from: '2030-04-06' })
  })

  it('acota los holds por unidad en el esquema anterior sin organization_id', async () => {
    const hold = { from_date: '2030-04-04', to_date: '2030-04-06', expires_at: 'infinity' }
    tables.reservation_holds.push(
      { ...hold, id: 'hold-b', unit_id: UNIT_B },
      { ...hold, id: 'hold-a', unit_id: UNIT_A },
    )
    const db = fixture.db!
    const from = db.from.bind(db)
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'reservation_holds') {
        query.or = () => {
          query.then = (resolve, reject) => Promise.resolve({
            data: null, error: { code: '42703', message: 'column organization_id does not exist' },
          }).then(resolve, reject)
          return query
        }
      }
      return query
    })
    expect(await availability()).toEqual({ available: false, next_available_from: '2030-04-06' })
  })

  it('incluye una reserva histórica sin org solo a través de su unidad verificada', async () => {
    const reservation = {
      organization_id: null, check_in: '2030-04-04', check_out: '2030-04-06', status: 'confirmed',
    }
    tables.reservations.push({ ...reservation, id: 'legacy-b', unit_id: UNIT_B })
    expect(await availability()).toEqual({ available: true })
    tables.reservations.push({ ...reservation, id: 'legacy-a', unit_id: UNIT_A })
    expect(await availability()).toEqual({ available: false, next_available_from: '2030-04-06' })
  })

  it('no pierde la ocupación si el checkout promueve un apartado durante la lectura', async () => {
    tables.reservation_holds.push({
      id: 'hold-a', unit_id: UNIT_A, organization_id: 'org-a',
      from_date: '2030-04-04', to_date: '2030-04-06', expires_at: '2099-01-01T00:00:00Z',
    })
    const db = fixture.db!
    const from = db.from.bind(db)
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'reservation_holds') {
        const read = query.then.bind(query)
        query.then = (resolve, reject) => {
          tables.reservation_holds.length = 0
          tables.reservations.push({
            id: 'promoted-a', unit_id: UNIT_A, organization_id: 'org-a',
            check_in: '2030-04-04', check_out: '2030-04-06', status: 'confirmed',
          })
          return read(resolve, reject)
        }
      }
      return query
    })
    expect(await availability()).toEqual({ available: false, next_available_from: '2030-04-06' })
  })

  it('una reservación con checkout infinity bloquea sin anunciar un siguiente día libre', async () => {
    tables.reservations.push({
      id: 'reservation-a', organization_id: 'org-a', unit_id: UNIT_A,
      check_in: '2030-04-04', check_out: 'infinity', status: 'confirmed',
    })
    expect(await availability()).toEqual({ available: false })
  })

  it('excluye contratos archivados como el calendario', async () => {
    tables.contracts.push({
      id: 'contract-a', org_id: 'org-a', unit_id: UNIT_A, status: 'active',
      start_date: '2030-01-01', end_date: null, archived_at: '2030-03-01T00:00:00Z',
    })
    expect(await availability()).toEqual({ available: true })
  })

  it('ignora checkout del mismo día, cancelaciones, tentativas vencidas y filas de otra org', async () => {
    const reservation = { unit_id: UNIT_A, organization_id: 'org-a', check_in: '2030-04-02', check_out: '2030-04-05' }
    tables.reservations.push(
      { ...reservation, status: 'confirmed', check_out: '2030-04-03' },
      { ...reservation, status: 'cancelled' },
      { ...reservation, status: 'tentative', hold_expires_at: '2000-01-01T00:00:00+00:00' },
      { ...reservation, status: 'tentative', hold_expires_at: '-infinity' },
      { ...reservation, organization_id: 'org-b', status: 'confirmed' },
    )
    for (const org_id of ['org-a', 'org-b']) {
      tables.contracts.push({
        org_id, unit_id: UNIT_A, start_date: '2030-04-01', end_date: null, archived_at: null,
        status: org_id === 'org-a' ? 'pending' : 'active',
      })
    }
    tables.unit_blocks.push({ org_id: 'org-b', unit_id: UNIT_A, start_date: '2030-04-03', end_date: '2030-04-07' })
    expect(await availability()).toEqual({ available: true })
    tables.reservations.push({ ...reservation, status: 'tentative', hold_expires_at: '2099-01-01T00:00:00+00:00' })
    expect(await availability()).toEqual({ available: false, next_available_from: '2030-04-05' })
  })
})
