// Contrato de /api/v1/tasks (GET tasks:read · POST tasks:write → task.create).
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/tasks/route'
import { call, ids, ORG_A } from './harness'
import { useWorld, describeRead, describeWrite, describeForeignRefs } from './contract'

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
      { name: 'status=pending', query: { status: 'pending' }, ids: [ids.taskA3, ids.taskA1] },
      { name: 'priority=urgent', query: { priority: 'urgent' }, ids: [ids.taskA1] },
      { name: 'assigned_to=fran', query: { assigned_to: 'fran' }, ids: [ids.taskA3, ids.taskA2] },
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
})
