// Contrato de /api/v1/units (GET units:read · POST units:write → unit.create).
// Ver harness.ts para qué es real y qué es simulado.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/units/route'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import { call, ids, newWorld, DEFAULT_DB_OPTIONS, ORG_A, ORG_B, resolverKey } from './harness'
import { useWorld, describeRead, describeWrite, knownBug } from './contract'

const ctx = useWorld()

describe('GET /v1/units', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/units',
    scope: 'units:read',
    wrongScope: 'units:write',
    idsA: [ids.unitA3, ids.unitA2, ids.unitA1],
    idsB: [ids.unitB2, ids.unitB1],
    shape: ['id', 'org_id', 'number', 'floor', 'type', 'status', 'area_m2', 'bedrooms', 'bathrooms', 'amenities', 'notes', 'created_at', 'updated_at'],
    secretB: 'SECRETO-B',
    filters: [{ name: 'status=available', query: { status: 'available' }, ids: [ids.unitA3, ids.unitA2], idsB: [ids.unitB2] }],
  })

  it('limit se acota a [1, 200] y un valor no numérico cae al default 50', async () => {
    const key = await ctx.w.key({ scopes: ['units:read'] })
    const get = (limit: string) => call(route.GET, { path: '/units', key, query: { limit } })
    expect((await get('1000')).json.pagination.limit).toBe(200)
    expect((await get('0')).json.pagination.limit).toBe(1)
    expect((await get('-5')).json.pagination.limit).toBe(1)
    expect((await get('abc')).json.pagination.limit).toBe(50)
  })
})

describe('POST /v1/units', () => {
  // NOTA: los casos genéricos de describeWrite usan el doble permisivo (sin building_id). Cuando se
  // corrija el bug de building_id (más abajo) y pase a ser obligatorio, `body/altBody/bodyB/altBodyB`
  // deben incluir un building_id de la org correspondiente (BLD_A / BLD_B).
  describeWrite(ctx, {
    route: route.POST,
    path: '/units',
    scope: 'units:write',
    wrongScope: 'units:read',
    actionType: 'unit.create',
    endpoint: '/v1/units',
    entityTable: 'units',
    entityType: 'unit',
    body: () => ({ number: 'NEW-1', type: 'STR', floor: 3 }),
    altBody: () => ({ number: 'NEW-2' }),
    invalidBodies: [
      { name: 'sin number', body: {} },
      { name: 'number vacío', body: { number: '   ' } },
      { name: 'type fuera del catálogo', body: { number: 'X', type: 'CASTILLO' } },
      { name: 'status fuera del catálogo', body: { number: 'X', status: 'vendida' } },
      { name: 'body que no es objeto', body: 'hola' },
    ],
    defaultAtL2: 'REQUIRE_APPROVAL',
    autoPolicy: { autonomy_level: 2, per_action: { 'unit.create': 'AUTO' } },
    checkCreated: (row, body) => {
      expect(row).toMatchObject({ number: body.number, type: 'STR', floor: 3, status: 'available' })
    },
  })

  // El 23505 se simula con UNIQUE (org_id, number) del doble permisivo; lo que se afirma es el
  // mapeo de cualquier unique_violation a 409 'duplicate' (la restricción real es por building).
  it('unidad duplicada (unique_violation 23505) → 409 duplicate, sin fila nueva ni audit de acción', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['units:write'] })
    w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2, per_action: { 'unit.create': 'AUTO' } })
    const units = w.db.count('units')
    const runs = w.db.count('agent_runs')
    const r = await call(route.POST, { method: 'POST', path: '/units', key, body: { number: '101' } })
    expect(r.status).toBe(409)
    expect(r.json.error.code).toBe('duplicate')
    expect(w.db.count('units')).toBe(units)
    expect(w.db.count('agent_actions')).toBe(0)
    expect(w.db.count('agent_runs')).toBe(runs) // el run sintético es perezoso: sin éxito no hay run
  })

  // BUG: el esquema real exige units.building_id NOT NULL (migración 20260429041233:108-114;
  // la unicidad pasó a UNIQUE (building_id, number)), pero ni POST /v1/units ni el dispatcher de
  // 'unit.create' reciben ni envían building_id: contra la BD real el insert falla (23502) y la
  // API responde 500 insert_error SIEMPRE. El resto de este archivo usa el doble permisivo por
  // defecto (ver harness.ts) para ejercitar el contrato; los casos de abajo usan un mundo con
  // el NOT NULL / UNIQUE reales y edificios de ambas orgs, de modo que una corrección que
  // agregue building_id al body (validado contra la org) los vuelva verdes.
  // Fuente: src/app/api/v1/units/route.ts:87 (insert) y dispatcher.ts:100 (case 'unit.create').
  const BLD_A = '00000000-0000-4000-8000-0000000000a1'
  const BLD_B = '00000000-0000-4000-8000-0000000000b2'
  const realSchemaWorld = () =>
    newWorld(
      { buildings: [{ id: BLD_A, org_id: ORG_A, name: 'Mateos 809P' }, { id: BLD_B, org_id: ORG_B, name: 'Edificio B' }] },
      { ...DEFAULT_DB_OPTIONS, notNull: { units: ['building_id'] }, unique: { ...DEFAULT_DB_OPTIONS.unique, units: [['building_id', 'number']] } }
    )
  const autoUnits = { autonomy_level: 2, per_action: { 'unit.create': 'AUTO' } }

  knownBug(
    'POST /v1/units con el building_id de la org no crea la unidad (insert sin building_id → 500)',
    async () => {
      const w = await realSchemaWorld()
      const key = await w.key({ scopes: ['units:write'] })
      w.policy(ORG_A, 'alicia-ops', autoUnits)
      const r = await call(route.POST, { method: 'POST', path: '/units', key, body: { number: 'NEW-9', building_id: BLD_A } })
      return { r, w }
    },
    ({ r, w }) => {
      expect(r.status).toBe(500)
      expect(r.json.error.code).toBe('insert_error')
      expect(w.db.rows('units', { number: 'NEW-9' })).toHaveLength(0)
    },
    ({ r, w }) => {
      expect(r.status).toBe(200)
      expect(w.db.rows('units', { id: r.json.data.id })[0]).toMatchObject({ org_id: ORG_A, building_id: BLD_A, number: 'NEW-9' })
    }
  )

  knownBug(
    'POST /v1/units con un building_id de OTRA org: debería ser 404 y no crear nada (hoy 500 por el NOT NULL)',
    async () => {
      const w = await realSchemaWorld()
      const key = await w.key({ scopes: ['units:write'] })
      w.policy(ORG_A, 'alicia-ops', autoUnits)
      const r = await call(route.POST, { method: 'POST', path: '/units', key, body: { number: 'NEW-9', building_id: BLD_B } })
      return { r, w }
    },
    ({ r }) => expect(r.status).toBe(500),
    ({ r, w }) => {
      expect(r.status).toBe(404)
      expect(w.db.rows('units', { number: 'NEW-9' })).toHaveLength(0)
    }
  )

  knownBug(
    'conceder una aprobación unit.create no crea la unidad (el dispatcher tampoco envía building_id)',
    async () => {
      const w = await realSchemaWorld()
      const key = await w.key({ scopes: ['units:write'] })
      const resolver = await resolverKey(w)
      const p = await call(route.POST, { method: 'POST', path: '/units', key, body: { number: 'NEW-9', building_id: BLD_A } })
      const g = await call(grantRoute.POST, { method: 'POST', path: `/approvals/${p.json.data.approval_id}/grant`, key: resolver })
      return { p, g, w }
    },
    ({ p, g, w }) => {
      expect(p.status).toBe(202)
      expect(g.status).toBe(500)
      expect(g.json.error.code).toBe('dispatch_failed')
      expect(w.db.rows('units', { number: 'NEW-9' })).toHaveLength(0)
    },
    ({ g, w }) => {
      expect(g.status).toBe(200)
      expect(w.db.rows('units', { number: 'NEW-9' })[0]).toMatchObject({ org_id: ORG_A, building_id: BLD_A })
    }
  )

  // GUARDA DE REGRESIÓN para la corrección de arriba (hoy pasa porque el insert sin building_id
  // choca con el NOT NULL, no porque se valide la org). Si el dispatcher copia building_id del
  // payload SIN verificar la org (la FK real solo comprueba que el edificio exista), conceder una
  // aprobación con el edificio de B crearía una unidad de A colgando de un edificio de B y este
  // test se pone rojo. Debe fallar el grant (dispatch_failed), no crear la unidad y dejarla pending.
  it('conceder una aprobación unit.create con un building_id de OTRA org NO crea la unidad (guarda de regresión)', async () => {
    const w = await realSchemaWorld()
    const resolver = await resolverKey(w)
    w.db.tables.agent_approvals.push({
      id: '00000000-0000-4000-8000-000000000501', org_id: ORG_A, agent_id: 'alicia-ops', action_type: 'unit.create',
      payload: { number: 'NEW-9', building_id: BLD_B }, status: 'pending',
      requested_at: '2026-05-02T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
    })
    const g = await call(grantRoute.POST, { method: 'POST', path: '/approvals/00000000-0000-4000-8000-000000000501/grant', key: resolver })
    expect(g.status).toBe(500)
    expect(g.json.error.code).toBe('dispatch_failed')
    expect(w.db.rows('units', { number: 'NEW-9' })).toHaveLength(0)
    expect(w.db.rows('agent_approvals', { id: '00000000-0000-4000-8000-000000000501' })[0].status).toBe('pending')
  })

  it('la aprobación encolada por la credencial A queda en la org A (no en B)', async () => {
    const w = ctx.w
    const keyA = await w.key({ scopes: ['units:write'] })
    const r = await call(route.POST, { method: 'POST', path: '/units', key: keyA, body: { number: 'SOLO-A' } })
    expect(r.status).toBe(202)
    const approval = w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0]
    expect(approval.org_id).toBe(ORG_A)
    expect(approval.org_id).not.toBe(ORG_B)
  })
})
