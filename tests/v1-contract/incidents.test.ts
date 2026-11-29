// Contrato de /api/v1/incidents (GET incidents:read · POST incidents:write → incident.create).
// Ver harness.ts para qué es real y qué es simulado.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/incidents/route'
import { call, ids, ORG_A } from './harness'
import { useWorld, describeRead, describeWrite, describeForeignRefs } from './contract'

const ctx = useWorld()
const MISSING = '99999999-9999-4999-8999-999999999999'

describe('GET /v1/incidents', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/incidents',
    scope: 'incidents:read',
    wrongScope: 'incidents:write',
    idsA: [ids.incidentA3, ids.incidentA2, ids.incidentA1],
    idsB: [ids.incidentB1],
    shape: ['id', 'org_id', 'unit_id', 'reported_by', 'title', 'description', 'status', 'priority', 'assigned_to', 'assigned_phone', 'estimated_cost', 'actual_cost', 'created_at', 'updated_at'],
    secretB: 'SECRETO-B',
    filters: [
      { name: 'status=open', query: { status: 'open' }, ids: [ids.incidentA3, ids.incidentA1] },
      { name: 'priority=urgent', query: { priority: 'urgent' }, ids: [ids.incidentA1] },
      { name: 'unit_id', query: { unit_id: ids.unitA1 }, ids: [ids.incidentA3, ids.incidentA1] },
    ],
  })

  it('filtrar por la unidad de la org B no devuelve nada a la org A', async () => {
    const key = await ctx.w.key({ scopes: ['incidents:read'] })
    const r = await call(route.GET, { path: '/incidents', key, query: { unit_id: ids.unitB1 } })
    expect(r.status).toBe(200)
    expect(r.json.data).toEqual([])
  })
})

describe('POST /v1/incidents', () => {
  const autoPolicy = { autonomy_level: 2 }
  describeWrite(ctx, {
    route: route.POST,
    path: '/incidents',
    scope: 'incidents:write',
    wrongScope: 'incidents:read',
    actionType: 'incident.create',
    endpoint: '/v1/incidents',
    entityTable: 'incidents',
    entityType: 'incident',
    body: () => ({ title: 'Fuga en 101', unit_id: ids.unitA1, priority: 'high', estimated_cost: 500 }),
    altBody: () => ({ title: 'Foco fundido', unit_id: ids.unitA2 }),
    bodyB: () => ({ title: 'Fuga en 201', unit_id: ids.unitB1 }),
    altBodyB: () => ({ title: 'Foco en 202', unit_id: ids.unitB2 }),
    invalidBodies: [
      { name: 'sin title', body: {} },
      { name: 'title en blanco', body: { title: '   ' } },
      { name: 'body que no es objeto', body: [1, 2] },
    ],
    defaultAtL2: 'AUTO',
    autoPolicy,
    checkCreated: (row, body) => {
      expect(row).toMatchObject({ title: body.title, unit_id: ids.unitA1, status: 'open', priority: 'high', estimated_cost: 500, reported_by: null })
    },
  })

  describeForeignRefs(ctx, {
    route: route.POST,
    path: '/incidents',
    scope: 'incidents:write',
    actionType: 'incident.create',
    entityTable: 'incidents',
    autoPolicy,
    cases: [
      {
        name: 'unit_id de otra org',
        foreign: () => ({ title: 'x', unit_id: ids.unitB1 }),
        missing: () => ({ title: 'x', unit_id: MISSING }),
        foreignId: ids.unitB1,
        missingId: MISSING,
      },
      {
        name: 'reported_by de otra org',
        foreign: () => ({ title: 'x', reported_by: ids.occB1 }),
        missing: () => ({ title: 'x', reported_by: MISSING }),
        foreignId: ids.occB1,
        missingId: MISSING,
      },
    ],
  })

  it('sin unit_id ni reported_by la incidencia se crea (refs opcionales) con prioridad normal', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
    const r = await call(route.POST, { method: 'POST', path: '/incidents', key, body: { title: 'Ruido' } })
    expect(r.status).toBe(200)
    expect(w.db.rows('incidents', { id: r.json.data.id })[0]).toMatchObject({ unit_id: null, priority: 'normal', org_id: ORG_A })
  })
})
