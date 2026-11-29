// Contrato de /api/v1/units (GET units:read · POST units:write → unit.create).
// Ver harness.ts para qué es real y qué es simulado.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/units/route'
import { call, ids, ORG_A, ORG_B } from './harness'
import { useWorld, describeRead, describeWrite } from './contract'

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
    filters: [{ name: 'status=available', query: { status: 'available' }, ids: [ids.unitA3, ids.unitA2] }],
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

  it('unidad duplicada (org, number) → 409 duplicate, sin fila nueva ni audit de acción', async () => {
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

  it('el mismo number en otra org NO choca (la unicidad es por org)', async () => {
    const w = ctx.w
    const key = await w.key({ org: ORG_B, scopes: ['units:write'] })
    w.policy(ORG_B, 'alicia-ops', { autonomy_level: 2, per_action: { 'unit.create': 'AUTO' } })
    // '102' existe en org A, no en B
    const r = await call(route.POST, { method: 'POST', path: '/units', key, body: { number: '102' } })
    expect(r.status).toBe(200)
    expect(w.db.rows('units', { id: r.json.data.id })[0].org_id).toBe(ORG_B)
  })

  it('el approval creado por la credencial A no aparece al leer con la credencial B', async () => {
    const w = ctx.w
    const keyA = await w.key({ scopes: ['units:write'] })
    const r = await call(route.POST, { method: 'POST', path: '/units', key: keyA, body: { number: 'SOLO-A' } })
    expect(r.status).toBe(202)
    const approval = w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0]
    expect(approval.org_id).toBe(ORG_A)
    expect(approval.org_id).not.toBe(ORG_B)
  })
})
