// Contrato de /api/v1/tasks (GET tasks:read · POST tasks:write → task.create).
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/tasks/route'
import { call, ids, ORG_A } from './harness'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import { useWorld, describeRead, describeWrite, describeForeignRefs, knownBug } from './contract'

const ctx = useWorld()
const MISSING = '99999999-9999-4999-8999-999999999999'

describe('GET /v1/tasks', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/tasks',
    scope: 'tasks:read',
    wrongScope: 'tasks:write',
    idsA: [ids.taskA3, ids.taskA2, ids.taskA1],
    idsB: [ids.taskB1],
    shape: ['id', 'org_id', 'title', 'description', 'assigned_to', 'created_by', 'entity_type', 'entity_id', 'due_date', 'status', 'priority', 'created_at'],
    secretB: 'SECRETO-B',
    filters: [
      { name: 'status=pending', query: { status: 'pending' }, ids: [ids.taskA3, ids.taskA1], idsB: [ids.taskB1] },
      { name: 'priority=urgent', query: { priority: 'urgent' }, ids: [ids.taskA1], idsB: [] },
      { name: 'assigned_to=fran', query: { assigned_to: 'fran' }, ids: [ids.taskA3, ids.taskA2], idsB: [] },
    ],
  })
})

describe('POST /v1/tasks', () => {
  const autoPolicy = { autonomy_level: 2 }
  describeWrite(ctx, {
    route: route.POST,
    path: '/tasks',
    scope: 'tasks:write',
    wrongScope: 'tasks:read',
    actionType: 'task.create',
    endpoint: '/v1/tasks',
    entityTable: 'tasks',
    entityType: 'task',
    body: () => ({ title: 'Llamar a Beto', entity_type: 'unit', entity_id: ids.unitA1, priority: 'urgent' }),
    altBody: () => ({ title: 'Revisar boiler' }),
    bodyB: () => ({ title: 'Llamar a Beto', entity_type: 'unit', entity_id: ids.unitB1 }),
    altBodyB: () => ({ title: 'Revisar boiler B' }),
    invalidBodies: [
      { name: 'sin title', body: {} },
      { name: 'title en blanco', body: { title: '  ' } },
      { name: 'body que no es objeto', body: 42 },
    ],
    defaultAtL2: 'AUTO',
    autoPolicy,
    checkCreated: (row, body) => {
      expect(row).toMatchObject({
        title: body.title, status: 'pending', priority: 'urgent',
        created_by: 'agent:alicia-ops', entity_type: 'unit', entity_id: ids.unitA1,
      })
    },
  })

  describeForeignRefs(ctx, {
    route: route.POST,
    path: '/tasks',
    scope: 'tasks:write',
    actionType: 'task.create',
    entityTable: 'tasks',
    autoPolicy,
    cases: [
      {
        name: 'entity_id (unit) de otra org',
        foreign: () => ({ title: 'x', entity_type: 'unit', entity_id: ids.unitB1 }),
        missing: () => ({ title: 'x', entity_type: 'unit', entity_id: MISSING }),
        foreignId: ids.unitB1,
        missingId: MISSING,
      },
      {
        name: 'entity_id (contract) de otra org',
        foreign: () => ({ title: 'x', entity_type: 'contract', entity_id: ids.contractB1 }),
        missing: () => ({ title: 'x', entity_type: 'contract', entity_id: MISSING }),
        foreignId: ids.contractB1,
        missingId: MISSING,
      },
    ],
  })

  it('entity_type no soportado (o del prototipo) con entity_id → 404 y no inserta', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['tasks:write'] })
    w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
    const tasks = w.db.count('tasks')
    for (const entity_type of ['constructor', '__proto__', 'tabla_inventada', undefined]) {
      const r = await call(route.POST, {
        method: 'POST', path: '/tasks', key, body: { title: 'x', entity_type, entity_id: ids.unitA1 },
      })
      expect(r.status, String(entity_type)).toBe(404)
      expect(r.json.error.message).toContain('entity_type no soportado')
    }
    expect(w.db.count('tasks')).toBe(tasks)
  })

  it('sin entity_id la task se crea aunque traiga entity_type', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['tasks:write'] })
    w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
    const r = await call(route.POST, { method: 'POST', path: '/tasks', key, body: { title: 'x', entity_type: 'lo-que-sea' } })
    expect(r.status).toBe(200)
  })

  knownBug(
    'una priority fuera del CHECK de tasks (urgent|normal|low) llega al INSERT (500) en vez de rechazarse con 400',
    async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['tasks:write'] })
      w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
      return call(route.POST, { method: 'POST', path: '/tasks', key, body: { title: 'x', priority: 'high' } })
    },
    (r) => {
      expect(r.status).toBe(500)
      expect(r.json.error.code).toBe('insert_error')
    },
    (r) => expect(r.status).toBe(400)
  )

  // BUG: igual que incidents: AGENTS.md exige created_by_agent_id en la fila de tasks; la ruta
  // (tasks/route.ts:88) y el dispatcher (dispatcher.ts:87) solo escriben created_by='agent:<id>'.
  knownBug(
    'la task creada por un agente no guarda created_by_agent_id (directo y vía aprobación)',
    async () => {
      const w = ctx.w
      w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
      const direct = await call(route.POST, { method: 'POST', path: '/tasks', key: await w.key({ scopes: ['tasks:write'] }), body: { title: 'directa' } })
      const hugo = await w.key({ agent: 'hugo-cos', scopes: ['tasks:write'] })
      const p = await call(route.POST, { method: 'POST', path: '/tasks', key: hugo, body: { title: 'aprobada' } })
      const g = await call(grantRoute.POST, { method: 'POST', path: `/approvals/${p.json.data.approval_id}/grant`, key: await w.key({ scopes: ['approvals:resolve'] }) })
      return {
        direct: w.db.rows('tasks', { id: direct.json.data.id })[0],
        approved: w.db.rows('tasks', { id: g.json.data.result.id })[0],
      }
    },
    ({ direct, approved }) => {
      expect(direct.created_by_agent_id ?? null).toBeNull()
      expect(approved.created_by_agent_id ?? null).toBeNull()
      // lo que sí se escribe hoy: created_by="agent:<id>"
      expect(direct.created_by).toBe('agent:alicia-ops')
      expect(approved.created_by).toBe('agent:hugo-cos')
    },
    ({ direct, approved }) => {
      expect(direct.created_by_agent_id).toBe('alicia-ops')
      expect(approved.created_by_agent_id).toBe('hugo-cos')
    }
  )
})
