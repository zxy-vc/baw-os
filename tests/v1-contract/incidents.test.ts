// Contrato de /api/v1/incidents (GET incidents:read · POST incidents:write → incident.create).
// Ver harness.ts para qué es real y qué es simulado.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/incidents/route'
import { call, ids, ORG_A } from './harness'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import { useWorld, describeRead, describeWrite, describeForeignRefs, knownBug } from './contract'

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
      { name: 'status=open', query: { status: 'open' }, ids: [ids.incidentA3, ids.incidentA1], idsB: [ids.incidentB1] },
      { name: 'priority=urgent', query: { priority: 'urgent' }, ids: [ids.incidentA1], idsB: [ids.incidentB1] },
      { name: 'unit_id', query: { unit_id: ids.unitA1 }, ids: [ids.incidentA3, ids.incidentA1], idsB: [] },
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
    altBody: () => ({ title: 'Foco fundido', unit_id: ids.unitA2, priority: 'low' }),
    bodyB: () => ({ title: 'Fuga en 201', unit_id: ids.unitB1, priority: 'high' }),
    altBodyB: () => ({ title: 'Foco en 202', unit_id: ids.unitB2, priority: 'low' }),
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

  it('sin unit_id ni reported_by (refs opcionales) la incidencia se crea', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
    const r = await call(route.POST, { method: 'POST', path: '/incidents', key, body: { title: 'Ruido', priority: 'low' } })
    expect(r.status).toBe(200)
    expect(w.db.rows('incidents', { id: r.json.data.id })[0]).toMatchObject({ unit_id: null, reported_by: null, priority: 'low', org_id: ORG_A })
  })

  // BUG: el default de prioridad es 'normal' (route.ts:68,88 y dispatcher.ts:55) pero el enum
  // incident_priority del esquema versionado es low|medium|high|urgent (migración
  // 20260328010000:11): una incidencia SIN priority —o con 'normal'— falla en el INSERT (500
  // insert_error) y la prioridad nunca se valida antes. Aplica también al camino aprobado.
  knownBug(
    'POST /v1/incidents sin priority usa el default "normal", fuera del enum incident_priority',
    async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['incidents:write'] })
      w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
      const r = await call(route.POST, { method: 'POST', path: '/incidents', key, body: { title: 'Ruido' } })
      return { r, rows: w.db.count('incidents') }
    },
    ({ r, rows }) => {
      expect(r.status).toBe(500)
      expect(r.json.error.code).toBe('insert_error')
      expect(rows).toBe(4) // solo las sembradas
    },
    ({ r }) => expect(r.status).toBe(200)
  )

  knownBug(
    'una priority inválida llega al INSERT (500) en vez de rechazarse con 400',
    async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['incidents:write'] })
      w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
      return call(route.POST, { method: 'POST', path: '/incidents', key, body: { title: 'x', priority: 'banana' } })
    },
    (r) => {
      expect(r.status).toBe(500)
      expect(r.json.error.code).toBe('insert_error')
    },
    (r) => expect(r.status).toBe(400)
  )

  // BUG: AGENTS.md (§Atribución de agentes) exige created_by_agent_id en la fila de incidents y
  // tasks (la columna existe: 20260523232305). Ni la ruta (incidents/route.ts:80-90) ni el
  // dispatcher (dispatcher.ts:48-60) lo escriben.
  knownBug(
    'la incidencia creada por un agente no guarda created_by_agent_id (camino directo)',
    async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['incidents:write'] })
      w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
      const r = await call(route.POST, { method: 'POST', path: '/incidents', key, body: { title: 'Fuga', priority: 'high' } })
      return w.db.rows('incidents', { id: r.json.data.id })[0]
    },
    (row) => expect(row.created_by_agent_id ?? null).toBeNull(),
    (row) => expect(row.created_by_agent_id).toBe('alicia-ops')
  )

  knownBug(
    'la incidencia creada al conceder una aprobación no guarda created_by_agent_id del agente solicitante (camino dispatcher)',
    async () => {
      const w = ctx.w
      // el solicitante es hugo-cos; quien resuelve es otra credencial (alicia-ops)
      const key = await w.key({ agent: 'hugo-cos', scopes: ['incidents:write'] })
      const resolver = await w.key({ scopes: ['approvals:resolve'] })
      const p = await call(route.POST, { method: 'POST', path: '/incidents', key, body: { title: 'Fuga', priority: 'high' } })
      const g = await call(grantRoute.POST, { method: 'POST', path: `/approvals/${p.json.data.approval_id}/grant`, key: resolver })
      return w.db.rows('incidents', { id: g.json.data.result.id })[0]
    },
    (row) => expect(row.created_by_agent_id ?? null).toBeNull(),
    (row) => expect(row.created_by_agent_id).toBe('hugo-cos')
  )

})
